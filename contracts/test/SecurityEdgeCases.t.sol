// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Fixture} from "./Base.t.sol";
import {InvoiceDeposit} from "../src/InvoiceDeposit.sol";
import {InvoiceFactory} from "../src/InvoiceFactory.sol";
import {MerchantVault} from "../src/MerchantVault.sol";
import {DestinationKind} from "../src/DestinationKind.sol";
import {MockFiatToken} from "./mocks/MockFiatToken.sol";

/// @dev Token mock that reverts transfers to a specific recipient (simulates a blacklisted treasury).
contract RevertingTreasuryToken is MockFiatToken {
    address public blockedRecipient;

    function setBlockedRecipient(address who) external {
        blockedRecipient = who;
    }

    function transfer(address to, uint256 value) public override returns (bool) {
        if (to == blockedRecipient) revert("recipient blocked");
        return super.transfer(to, value);
    }
}

contract SecurityEdgeCasesTest is Fixture {
    function test_vaultTimelockCannotBeBypassedBeforeDelay() public {
        MerchantVault.Settlement memory next = MerchantVault.Settlement({
            mode: MerchantVault.Mode.INSTANT_FORWARD,
            destination: merchantAWallet,
            threshold: 0,
            interval: 0
        });

        vm.prank(merchantAOwner);
        vaultA.scheduleSettlement(next);

        uint64 effectiveAt = vaultA.pendingSettlement().effectiveAt;
        assertEq(effectiveAt, uint64(block.timestamp) + DELAY);

        // One second before effectiveAt must revert.
        vm.warp(effectiveAt - 1);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(MerchantVault.NotYetEffective.selector, effectiveAt));
        vaultA.applyPendingSettlement();

        // Non-owner cannot cancel or schedule.
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        vaultA.cancelPendingSettlement();

        // Owner switching back to BALANCE_IN_VAULT takes effect immediately and clears pending.
        vm.prank(merchantAOwner);
        vaultA.scheduleSettlement(
            MerchantVault.Settlement({
                mode: MerchantVault.Mode.BALANCE_IN_VAULT,
                destination: address(0),
                threshold: 0,
                interval: 0
            })
        );
        assertEq(vaultA.pendingSettlement().effectiveAt, 0);
        assertEq(uint256(vaultA.settlement().mode), uint256(MerchantVault.Mode.BALANCE_IN_VAULT));
    }

    function test_vaultDisablesRenounceOwnershipAndBlocksSettlementRescue() public {
        vm.prank(merchantAOwner);
        vm.expectRevert(MerchantVault.RenounceDisabled.selector);
        vaultA.renounceOwnership();

        usdc.mint(address(vaultA), 50e6);
        vm.prank(merchantAOwner);
        vm.expectRevert(MerchantVault.CannotRescueSettlementToken.selector);
        vaultA.rescueToken(IERC20(address(usdc)), merchantAWallet, 50e6);
    }

    function test_invoiceDepositFailsOpenWhenTreasuryTransferReverts() public {
        RevertingTreasuryToken token = new RevertingTreasuryToken();
        token.setBlockedRecipient(treasury);

        InvoiceDeposit localImpl = new InvoiceDeposit(IERC20(address(token)), treasury, MAX_FEE, VERSION);
        InvoiceFactory localFactory = new InvoiceFactory(address(localImpl), vaults);

        bytes32 inv = invoiceId("fee-fail-open");
        address depositAddr = localFactory.predict(MERCHANT_A, inv, merchantAWallet, DestinationKind.DIRECT, FEE);
        token.mint(depositAddr, 1_000e6);

        vm.prank(relayer);
        localFactory.deployAndSweep(MERCHANT_A, inv, merchantAWallet, DestinationKind.DIRECT, FEE);

        // Treasury received 0; merchant received 100% of the payment.
        assertEq(token.balanceOf(treasury), 0);
        assertEq(token.balanceOf(merchantAWallet), 1_000e6);
        assertEq(token.balanceOf(depositAddr), 0);
    }

    function test_invoiceDepositBlocksSettlementTokenRescueAndUnauthorizedRescue() public {
        bytes32 inv = invoiceId("rescue-guard");
        (address depositAddr,) = settleV(MERCHANT_A, inv, address(vaultA));

        MockFiatToken accidental = new MockFiatToken();
        accidental.mint(depositAddr, 25e6);

        // Attacker cannot rescue accidental tokens.
        vm.prank(attacker);
        vm.expectRevert(InvoiceDeposit.NotRescueAuthority.selector);
        InvoiceDeposit(depositAddr).rescueToken(IERC20(address(accidental)), attacker, 25e6);

        // Vault owner cannot rescue the settlement token.
        vm.prank(merchantAOwner);
        vm.expectRevert(InvoiceDeposit.CannotRescueSettlementToken.selector);
        InvoiceDeposit(depositAddr).rescueToken(IERC20(address(usdc)), merchantAWallet, 1);

        // Vault owner CAN rescue accidental non-settlement tokens.
        vm.prank(merchantAOwner);
        InvoiceDeposit(depositAddr).rescueToken(IERC20(address(accidental)), merchantAWallet, 25e6);
        assertEq(accidental.balanceOf(merchantAWallet), 25e6);
    }

    function testFuzz_feeSplitConservationAndCap(uint96 rawAmount, uint16 rawFeeBps) public {
        uint256 amount = bound(uint256(rawAmount), 1, 1_000_000_000e6);
        uint16 feeBps = uint16(bound(uint256(rawFeeBps), 0, MAX_FEE));

        bytes32 inv = keccak256(abi.encode("fuzz-fee", amount, feeBps));
        address depositAddr = invoices.predict(MERCHANT_A, inv, address(vaultA), DestinationKind.VAULT, feeBps);
        usdc.mint(depositAddr, amount);

        uint256 treasuryBefore = usdc.balanceOf(treasury);
        uint256 vaultBefore = usdc.balanceOf(address(vaultA));

        invoices.deployAndSweep(MERCHANT_A, inv, address(vaultA), DestinationKind.VAULT, feeBps);

        uint256 feeDelta = usdc.balanceOf(treasury) - treasuryBefore;
        uint256 vaultDelta = usdc.balanceOf(address(vaultA)) - vaultBefore;

        assertEq(feeDelta + vaultDelta, amount);
        assertLe(feeDelta, (amount * MAX_FEE) / 10_000);
        assertEq(usdc.balanceOf(depositAddr), 0);
    }
}
