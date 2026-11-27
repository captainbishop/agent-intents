// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface ITapeOutProcessor {
    function netlist(uint256 id) external view returns (bytes memory);
    function circuitInfo(uint256 id) external view returns (uint32 inputs, uint32 outputs, uint32 state, uint32 gates);
    function eval(uint256 id, bytes calldata inputs) external view returns (bytes memory);
}

contract IntentEscrow is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Status { Unfunded, Open, Awarded, Submitted, Paid, Refunded }
    struct Intent {
        address principal;

        bytes32 specHash;
        uint32 expectedValue;
        uint256 maxFee;
        uint64 deadline;
        uint8 selectionMode;
        bool buyerReview;
        uint256 nonce;
        bytes32 policyHash;
    }
    struct Bid {
        bytes32 intentId;
        address solver;
        uint256 fee;
        uint32 etaSeconds;
        uint64 validUntil;
    }
    struct Job {
        address principal;

        uint32 expectedValue;
        bool buyerReview;
        uint64 deadline;
        uint256 maxFee;
        address solver;
        uint256 fee;
        bytes32 resultId;
        Status status;
    }

    bytes32 private constant INTENT_TYPEHASH = keccak256(
        "Intent(address principal,bytes32 specHash,uint32 expectedValue,uint256 maxFee,uint64 deadline,uint8 selectionMode,bool buyerReview,uint256 nonce,bytes32 policyHash)"
    );
    bytes32 private constant BID_TYPEHASH =
        keccak256("Bid(bytes32 intentId,address solver,uint256 fee,uint32 etaSeconds,uint64 validUntil)");
    bytes32 private constant EVIDENCE_TYPEHASH =
        keccak256("Evidence(bytes32 intentId,bytes32 resultId,uint32 actualValue)");

    IERC20 public immutable token;
    address public immutable awarder;
    address public immutable verifier;
    ITapeOutProcessor public immutable processor;
    uint256 public immutable circuitId;
    bytes32 public immutable policyHash;
    bool public constant exactFunding = true;

    mapping(bytes32 id => Job) public jobs;
    mapping(address principal => mapping(uint256 nonce => bool)) public usedNonces;
    mapping(bytes32 resultId => bool) public usedResults;

    error Unauthorized();
    error InvalidIntent();
    error InvalidBid();
    error InvalidEvidence();
    error InvalidPolicy();
    error InvalidState();
    error Expired();

    event IntentOpened(bytes32 indexed id, address indexed principal, uint256 maxFee, uint8 selectionMode, bytes32 specHash, bool buyerReview);
    event SolverAwarded(bytes32 indexed id, address indexed solver, uint256 fee);
    event ResultSubmitted(bytes32 indexed id, bytes32 indexed resultId);
    event PolicyEvaluated(bytes32 indexed id, uint256 indexed circuitId, uint32 actualValue, bool accepted);
    event JobClosed(bytes32 indexed id, uint256 paid, uint256 refunded);

    constructor(IERC20 token_, address awarder_, address verifier_, ITapeOutProcessor processor_, uint256 circuitId_, bytes32 netlistHash)
        EIP712("AgentIntents", "1")
    {
        (uint32 inputs, uint32 outputs, uint32 state,) = processor_.circuitInfo(circuitId_);
        if (inputs != 64 || outputs != 1 || state != 0 || keccak256(processor_.netlist(circuitId_)) != netlistHash) {
            revert InvalidPolicy();
        }
        token = token_;
        awarder = awarder_;
        verifier = verifier_;
        processor = processor_;
        circuitId = circuitId_;
        policyHash = keccak256(abi.encode(address(processor_), circuitId_, netlistHash));
    }

    /// @notice Lock the signed fee cap and open bidding for a job.
    function open(Intent calldata intent, bytes calldata signature) external nonReentrant returns (bytes32 id) {
        if (
            intent.maxFee == 0 || intent.expectedValue == 0 || intent.principal == address(0)
            || (intent.buyerReview && intent.expectedValue != 1)
            || intent.specHash == bytes32(0) || intent.deadline <= block.timestamp || intent.selectionMode > 2
            || intent.policyHash != policyHash || usedNonces[intent.principal][intent.nonce]
        ) revert InvalidIntent();

        id = _hashTypedDataV4(keccak256(abi.encode(INTENT_TYPEHASH, intent)));
        if (!SignatureChecker.isValidSignatureNow(intent.principal, id, signature)) revert Unauthorized();

        usedNonces[intent.principal][intent.nonce] = true;
        jobs[id] = Job({
            principal: intent.principal,

            expectedValue: intent.expectedValue,
            buyerReview: intent.buyerReview,
            deadline: intent.deadline,
            maxFee: intent.maxFee,
            solver: address(0),
            fee: 0,
            resultId: bytes32(0),
            status: Status.Open
        });

        uint256 balanceBefore = token.balanceOf(address(this));
        token.safeTransferFrom(intent.principal, address(this), intent.maxFee);
        if (token.balanceOf(address(this)) != balanceBefore + intent.maxFee) revert InvalidIntent();
        emit IntentOpened(id, intent.principal, intent.maxFee, intent.selectionMode, intent.specHash, intent.buyerReview);
    }

    /// @notice Award a live, signed bid within the buyer's fee and time limits.
    function award(Bid calldata bid, bytes calldata signature) external {
        if (msg.sender != awarder) revert Unauthorized();
        Job storage job = jobs[bid.intentId];
        if (job.status != Status.Open) revert InvalidState();
        if (
            bid.solver == address(0) || bid.fee == 0 || bid.fee > job.maxFee || bid.validUntil < block.timestamp
            || bid.etaSeconds == 0 || block.timestamp + bid.etaSeconds >= job.deadline
        ) revert InvalidBid();
        if (!SignatureChecker.isValidSignatureNow(bid.solver, _hashTypedDataV4(keccak256(abi.encode(BID_TYPEHASH, bid))), signature)) {
            revert Unauthorized();
        }
        job.status = Status.Awarded;
        job.solver = bid.solver;
        job.fee = bid.fee;
        emit SolverAwarded(bid.intentId, bid.solver, bid.fee);
    }

    /// @notice Record the evidence commitment from the selected solver.
    function submit(bytes32 id, bytes32 resultId) external {
        Job storage job = jobs[id];
        if (job.status != Status.Awarded) revert InvalidState();
        if (msg.sender != job.solver) revert Unauthorized();
        if (block.timestamp >= job.deadline) revert Expired();
        if (resultId == bytes32(0)) revert InvalidEvidence();
        job.status = Status.Submitted;
        job.resultId = resultId;
        emit ResultSubmitted(id, resultId);
    }

    /// @notice Evaluate the attested result in TapeOut and close escrow in the same transaction.
    function settle(bytes32 id, uint32 actualValue, bytes calldata signature) external nonReentrant {
        Job storage job = jobs[id];
        if (job.status != Status.Submitted) revert InvalidState();
        if (block.timestamp >= job.deadline) revert Expired();

        bytes32 proof = _hashTypedDataV4(keccak256(abi.encode(EVIDENCE_TYPEHASH, id, job.resultId, actualValue)));
        if (job.buyerReview && actualValue > 1) revert InvalidEvidence();
        address reviewer = job.buyerReview ? job.principal : verifier;
        if (!SignatureChecker.isValidSignatureNow(reviewer, proof, signature)) revert Unauthorized();

        bytes memory result = processor.eval{gas: 3_500_000}(circuitId, bytes.concat(
            _littleEndian(job.expectedValue), _littleEndian(actualValue)
        ));
        if (result.length != 1 || uint8(result[0]) > 1) revert InvalidPolicy();
        bool accepted = result[0] == 0x01 && !usedResults[job.resultId];
        emit PolicyEvaluated(id, circuitId, actualValue, accepted);

        if (accepted) usedResults[job.resultId] = true;
        _close(id, job, accepted);
    }

    /// @notice Return escrow for an unawarded job when the buyer cancels, or any active job after expiry.
    function refund(bytes32 id) external nonReentrant {
        Job storage job = jobs[id];
        if (job.status != Status.Open && job.status != Status.Awarded && job.status != Status.Submitted) {
            revert InvalidState();
        }
        if (block.timestamp < job.deadline && !(job.status == Status.Open && msg.sender == job.principal)) {
            revert Unauthorized();
        }
        _close(id, job, false);
    }

    function _close(bytes32 id, Job storage job, bool accepted) private {
        uint256 paid = accepted ? job.fee : 0;
        uint256 returned = job.maxFee - paid;
        job.status = accepted ? Status.Paid : Status.Refunded;
        if (paid != 0) token.safeTransfer(job.solver, paid);
        if (returned != 0) token.safeTransfer(job.principal, returned);
        emit JobClosed(id, paid, returned);
    }

    function _littleEndian(uint32 amount) private pure returns (bytes4) {
        return bytes4(
            ((amount & 0x000000ff) << 24) | ((amount & 0x0000ff00) << 8)
            | ((amount & 0x00ff0000) >> 8) | ((amount & 0xff000000) >> 24)
        );
    }
}
