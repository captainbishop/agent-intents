// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

contract DemoDollar is ERC20 {
    constructor(address buyer, address payer) ERC20("Demo Dollar", "dUSD") {
        _mint(buyer, 10_000 * 1e6);
        _mint(payer, 20_000 * 1e6);
    }

    /// @notice Number of decimal places for the demo token.
    function decimals() public pure override returns (uint8) {
        return 6;
    }
}
