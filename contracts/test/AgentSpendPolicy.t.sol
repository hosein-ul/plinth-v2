// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {AgentSpendPolicy} from "../src/AgentSpendPolicy.sol";

contract AgentSpendPolicyTest is Test {
    AgentSpendPolicy internal policy;
    address internal owner = makeAddr("owner");
    address internal agent = makeAddr("agent");
    address internal attacker = makeAddr("attacker");
    address internal merchantVault = makeAddr("merchantVault");
    address internal otherRecipient = makeAddr("otherRecipient");

    function setUp() public {
        policy = new AgentSpendPolicy();
        vm.warp(1_760_000_000);
    }

    function test_enforcesPerTxDailyRecipientAndExpiryCaps() public {
        uint64 expiry = uint64(block.timestamp + 2 days);
        vm.prank(owner);
        policy.configurePolicy(agent, 25e6, 50e6, expiry, merchantVault);

        // Unauthorized caller cannot consume allowance.
        vm.prank(attacker);
        vm.expectRevert(AgentSpendPolicy.UnauthorizedCaller.selector);
        policy.consumeAllowance(owner, agent, merchantVault, 10e6);

        // Wrong recipient rejected.
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentSpendPolicy.RecipientNotAllowed.selector, merchantVault, otherRecipient));
        policy.consumeAllowance(owner, agent, otherRecipient, 10e6);

        // Over per-tx limit rejected.
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentSpendPolicy.PerTxLimitExceeded.selector, 26e6, 25e6));
        policy.consumeAllowance(owner, agent, merchantVault, 26e6);

        // Two valid spends hit the 50 USDC daily cap.
        vm.prank(agent);
        policy.consumeAllowance(owner, agent, merchantVault, 25e6);
        vm.prank(agent);
        policy.consumeAllowance(owner, agent, merchantVault, 25e6);

        // Third spend same day rejected.
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentSpendPolicy.DailyLimitExceeded.selector, 51e6, 50e6));
        policy.consumeAllowance(owner, agent, merchantVault, 1e6);

        // Next day resets daily cap.
        vm.warp(block.timestamp + 1 days);
        (bool ok, uint256 rem) = policy.canSpend(owner, agent, merchantVault, 20e6);
        assertTrue(ok);
        assertEq(rem, 30e6);

        // After expiry, spend is rejected.
        vm.warp(expiry + 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentSpendPolicy.SessionExpired.selector, expiry));
        policy.consumeAllowance(owner, agent, merchantVault, 5e6);
    }

    function test_ownerRevocationTakesEffectImmediately() public {
        vm.prank(owner);
        policy.configurePolicy(agent, 10e6, 100e6, 0, address(0));

        vm.prank(owner);
        policy.revokePolicy(agent);

        vm.prank(agent);
        vm.expectRevert(AgentSpendPolicy.PolicyInactive.selector);
        policy.consumeAllowance(owner, agent, merchantVault, 1e6);
    }

    function testFuzz_dailyCapNeverExceeded(uint64 rawPerTx, uint64 rawDaily, uint64 rawFirst, uint64 rawSecond) public {
        uint128 maxPerTx = uint128(bound(uint256(rawPerTx), 1, 10_000e6));
        uint128 maxDaily = uint128(bound(uint256(rawDaily), maxPerTx, 100_000e6));
        uint256 first = bound(uint256(rawFirst), 1, maxPerTx);
        uint256 second = bound(uint256(rawSecond), 1, maxPerTx);

        vm.prank(owner);
        policy.configurePolicy(agent, maxPerTx, maxDaily, 0, merchantVault);

        vm.prank(agent);
        policy.consumeAllowance(owner, agent, merchantVault, first);

        if (first + second <= maxDaily) {
            vm.prank(agent);
            policy.consumeAllowance(owner, agent, merchantVault, second);
            (, uint128 spent) = policy.dailyUsage(owner, agent);
            assertEq(spent, first + second);
        } else {
            vm.prank(agent);
            vm.expectRevert(abi.encodeWithSelector(AgentSpendPolicy.DailyLimitExceeded.selector, first + second, maxDaily));
            policy.consumeAllowance(owner, agent, merchantVault, second);
        }
    }
}
