// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Fixture} from "./Base.t.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {InvoiceDeposit} from "../src/InvoiceDeposit.sol";
import {MerchantVault} from "../src/MerchantVault.sol";
import {DestinationKind} from "../src/DestinationKind.sol";

/// @dev Random sequence of deposits, deploys, sweeps, vault forwards and owner withdrawals by arbitrary callers.
contract Handler is Fixture {
    uint256 public totalMinted;
    uint256 public totalWithdrawnA;
    uint256 public totalWithdrawnB;
    address[] public touched;
    mapping(address => bool) internal seen;

    function init() external {
        setUp();
    }

    function _route(uint8 which) internal view returns (bytes32 m, address dest, DestinationKind kind) {
        if (which % 4 == 0) return (MERCHANT_A, address(vaultA), DestinationKind.VAULT);
        if (which % 4 == 1) return (MERCHANT_B, address(vaultB), DestinationKind.VAULT);
        if (which % 4 == 2) return (MERCHANT_A, merchantAWallet, DestinationKind.DIRECT);
        return (MERCHANT_B, merchantBOwner, DestinationKind.DIRECT);
    }

    function deposit(uint8 which, uint96 amount) external {
        bytes32 inv = keccak256(abi.encode("inv", which % 6));
        (bytes32 m, address v, DestinationKind k) = _route(which);
        address a = invoices.predict(m, inv, v, k, FEE);
        usdc.mint(a, amount);
        totalMinted += amount;
        if (!seen[a]) {
            seen[a] = true;
            touched.push(a);
        }
    }

    function settle(uint8 which, address caller) external {
        vm.assume(caller != address(0));
        bytes32 inv = keccak256(abi.encode("inv", which % 6));
        (bytes32 m, address v, DestinationKind k) = _route(which);
        vm.prank(caller);
        invoices.deployAndSweep(m, inv, v, k, FEE);
    }

    function directSweep(uint8 which, address caller) external {
        bytes32 inv = keccak256(abi.encode("inv", which % 6));
        (bytes32 m, address v, DestinationKind k) = _route(which);
        address a = invoices.predict(m, inv, v, k, FEE);
        if (a.code.length == 0) return;
        vm.prank(caller);
        InvoiceDeposit(a).sweep();
    }

    function vaultWithdraw(bool forA, uint96 amount) external {
        MerchantVault v = forA ? vaultA : vaultB;
        address owner = forA ? merchantAOwner : merchantBOwner;
        address dest = forA ? merchantAWallet : merchantBOwner;
        uint256 bal = v.balance();
        if (bal == 0) return;
        uint256 take = bound(uint256(amount), 1, bal);
        vm.prank(owner);
        v.withdraw(dest, take);
        if (forA) totalWithdrawnA += take;
        else totalWithdrawnB += take;
    }

    function scheduleAndForwardVaultA(uint64 warpSeconds) external {
        MerchantVault.Settlement memory s = vaultA.settlement();
        if (s.mode == MerchantVault.Mode.BALANCE_IN_VAULT) {
            vm.prank(merchantAOwner);
            vaultA.scheduleSettlement(
                MerchantVault.Settlement({
                    mode: MerchantVault.Mode.INSTANT_FORWARD,
                    destination: merchantAWallet,
                    threshold: 0,
                    interval: 0
                })
            );
            vm.warp(block.timestamp + DELAY + bound(uint256(warpSeconds), 0, 7 days));
            vaultA.applyPendingSettlement();
        }
        (bool ok,) = vaultA.canForward();
        if (ok) {
            vm.prank(relayer);
            vaultA.forward();
        }
    }

    function merchantAWalletAddr() external view returns (address) {
        return merchantAWallet;
    }

    function merchantBOwnerAddr() external view returns (address) {
        return merchantBOwner;
    }

    function maxFeeBps() external pure returns (uint16) {
        return MAX_FEE;
    }

    function touchedLength() external view returns (uint256) {
        return touched.length;
    }
}

contract InvariantsTest is StdInvariant, Fixture {
    Handler internal h;

    function setUp() public override {
        h = new Handler();
        h.init();
        targetContract(address(h));
        bytes4[] memory sels = new bytes4[](5);
        sels[0] = Handler.deposit.selector;
        sels[1] = Handler.settle.selector;
        sels[2] = Handler.directSweep.selector;
        sels[3] = Handler.vaultWithdraw.selector;
        sels[4] = Handler.scheduleAndForwardVaultA.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: sels}));
    }

    /// Conservation: every minted unit sits in an invoice address, a merchant vault or wallet, or the treasury.
    function invariant_noLeakage() public view {
        uint256 held = h.usdc().balanceOf(address(h.vaultA())) + h.usdc().balanceOf(address(h.vaultB()));
        held += h.usdc().balanceOf(h.treasury()) + h.usdc().balanceOf(h.merchantAWalletAddr()) + h.usdc().balanceOf(h.merchantBOwnerAddr());
        uint256 n = h.touchedLength();
        for (uint256 i = 0; i < n; ++i) {
            held += h.usdc().balanceOf(h.touched(i));
        }
        assertEq(held, h.totalMinted());
    }

    /// Merchants are isolated: gateway actors and factories never hold funds.
    function invariant_gatewayActorsNeverHoldFunds() public view {
        assertEq(h.usdc().balanceOf(h.relayer()), 0);
        assertEq(h.usdc().balanceOf(h.attacker()), 0);
        assertEq(h.usdc().balanceOf(address(h.invoices())), 0);
    }

    /// The treasury never holds more than the maximum fee share of everything ever minted.
    function invariant_treasuryShareIsCapped() public view {
        assertLe(h.usdc().balanceOf(h.treasury()), (h.totalMinted() * h.maxFeeBps()) / 10_000);
    }
}
