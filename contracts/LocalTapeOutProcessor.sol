// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @notice Development evaluator for one combinational NAND netlist in TAP-02 format.
contract LocalTapeOutProcessor {
    bytes private _netlist;

    error InvalidCircuit();

    constructor(bytes memory gates) {
        if (gates.length == 0 || gates.length % 7 != 0 || gates.length > 16000) revert InvalidCircuit();
        for (uint256 i; i < gates.length; i += 7) {
            uint256 output = 66 + i / 7;
            if (gates[i] != 0 || _signal(gates, i + 1) >= output || _signal(gates, i + 4) >= output) {
                revert InvalidCircuit();
            }
        }
        _netlist = gates;
    }

    /// @notice TAP-02 circuit metadata.
    function circuitInfo(uint256 id) external view returns (uint32, uint32, uint32, uint32) {
        if (id != 1) revert InvalidCircuit();
        return (64, 1, 0, uint32(_netlist.length / 7));
    }

    /// @notice Return the stored TapeOut netlist used for evaluation.
    function netlist(uint256 id) external view returns (bytes memory) {
        if (id != 1) revert InvalidCircuit();
        return _netlist;
    }

    /// @notice Evaluate NAND records and return the packed one-bit output.
    function eval(uint256 id, bytes calldata input) external view returns (bytes memory) {
        if (id != 1) revert InvalidCircuit();
        bytes memory gates = _netlist;
        bytes memory signals = new bytes(66 + gates.length / 7);
        signals[1] = 0x01;
        for (uint256 i; i < 64 && i / 8 < input.length; ++i) {
            signals[2 + i] = bytes1((uint8(input[i / 8]) >> (i % 8)) & 1);
        }
        for (uint256 i; i < gates.length; i += 7) {
            uint8 left = uint8(signals[_signal(gates, i + 1)]);
            uint8 right = uint8(signals[_signal(gates, i + 4)]);
            signals[66 + i / 7] = bytes1(1 - (left & right));
        }
        return abi.encodePacked(signals[signals.length - 1]);
    }

    function _signal(bytes memory gates, uint256 offset) private pure returns (uint256) {
        return (uint256(uint8(gates[offset])) << 16) | (uint256(uint8(gates[offset + 1])) << 8)
            | uint8(gates[offset + 2]);
    }
}
