// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title AgentSpendPolicy
/// @notice On-chain spend-cap and recipient-allowlist guard for autonomous AI agents and EIP-7702 session keys.
///
/// Each wallet owner configures strict per-transaction and rolling-day USDC limits, an optional
/// expiration timestamp, and an optional recipient restriction for each delegated agent key.
/// Even if an AI agent is prompt-injected, it cannot exceed these on-chain limits.
contract AgentSpendPolicy {
    struct SessionPolicy {
        uint128 maxPerTx;
        uint128 maxDaily;
        uint64 expiresAt; // 0 = no expiry
        address allowedRecipient; // address(0) = any recipient
        bool active;
    }

    struct DailyUsage {
        uint64 dayIndex;
        uint128 spent;
    }

    /// @dev owner => agent/sessionKey => policy
    mapping(address => mapping(address => SessionPolicy)) public policies;
    /// @dev owner => agent/sessionKey => daily spend window
    mapping(address => mapping(address => DailyUsage)) public dailyUsage;

    event PolicyConfigured(
        address indexed owner,
        address indexed agent,
        uint128 maxPerTx,
        uint128 maxDaily,
        uint64 expiresAt,
        address allowedRecipient
    );
    event PolicyRevoked(address indexed owner, address indexed agent);
    event AllowanceConsumed(
        address indexed owner,
        address indexed agent,
        address indexed recipient,
        uint256 amount,
        uint256 dailySpent
    );

    error ZeroAddress();
    error InvalidLimits();
    error PolicyInactive();
    error SessionExpired(uint64 expiresAt);
    error RecipientNotAllowed(address expected, address actual);
    error PerTxLimitExceeded(uint256 amount, uint256 maxPerTx);
    error DailyLimitExceeded(uint256 attemptedDaily, uint256 maxDaily);
    error UnauthorizedCaller();

    /// @notice Configure or update a spend policy for a delegated agent or EIP-7702 session key.
    function configurePolicy(
        address agent,
        uint128 maxPerTx,
        uint128 maxDaily,
        uint64 expiresAt,
        address allowedRecipient
    ) external {
        if (agent == address(0)) revert ZeroAddress();
        if (maxPerTx == 0 || maxDaily == 0 || maxPerTx > maxDaily) revert InvalidLimits();

        policies[msg.sender][agent] = SessionPolicy({
            maxPerTx: maxPerTx,
            maxDaily: maxDaily,
            expiresAt: expiresAt,
            allowedRecipient: allowedRecipient,
            active: true
        });
        emit PolicyConfigured(msg.sender, agent, maxPerTx, maxDaily, expiresAt, allowedRecipient);
    }

    /// @notice Immediately revoke an agent's spend policy.
    function revokePolicy(address agent) external {
        delete policies[msg.sender][agent];
        emit PolicyRevoked(msg.sender, agent);
    }

    /// @notice Check whether a proposed agent payment satisfies the owner's on-chain policy.
    function canSpend(address owner, address agent, address recipient, uint256 amount)
        external
        view
        returns (bool ok, uint256 remainingDaily)
    {
        SessionPolicy memory p = policies[owner][agent];
        if (!p.active) return (false, 0);
        if (p.expiresAt != 0 && block.timestamp > p.expiresAt) return (false, 0);
        if (p.allowedRecipient != address(0) && recipient != p.allowedRecipient) return (false, 0);
        if (amount == 0 || amount > p.maxPerTx) return (false, 0);

        uint64 today = uint64(block.timestamp / 1 days);
        DailyUsage memory u = dailyUsage[owner][agent];
        uint256 spentToday = u.dayIndex == today ? u.spent : 0;
        if (spentToday + amount > p.maxDaily) return (false, 0);
        return (true, p.maxDaily - (spentToday + amount));
    }

    /// @notice Atomically validate and record spend against the owner's policy.
    ///         Callable by either the owner or the authorized agent/session key itself.
    function consumeAllowance(address owner, address agent, address recipient, uint256 amount) external {
        if (msg.sender != owner && msg.sender != agent) revert UnauthorizedCaller();
        SessionPolicy memory p = policies[owner][agent];
        if (!p.active) revert PolicyInactive();
        if (p.expiresAt != 0 && block.timestamp > p.expiresAt) revert SessionExpired(p.expiresAt);
        if (p.allowedRecipient != address(0) && recipient != p.allowedRecipient) {
            revert RecipientNotAllowed(p.allowedRecipient, recipient);
        }
        if (amount == 0 || amount > p.maxPerTx) revert PerTxLimitExceeded(amount, p.maxPerTx);

        uint64 today = uint64(block.timestamp / 1 days);
        DailyUsage storage u = dailyUsage[owner][agent];
        uint256 spentToday = u.dayIndex == today ? u.spent : 0;
        uint256 nextSpent = spentToday + amount;
        if (nextSpent > p.maxDaily) revert DailyLimitExceeded(nextSpent, p.maxDaily);

        u.dayIndex = today;
        u.spent = uint128(nextSpent);
        emit AllowanceConsumed(owner, agent, recipient, amount, nextSpent);
    }
}
