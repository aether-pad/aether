// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IAetherGuard} from "./IAetherGuard.sol";

/// @title IAetherVault
/// @notice PLACEHOLDER. An interface only: there is no implementation, nothing
///         is deployed and nothing has been audited. Names and shapes may change.
///
///         One vault per person. It holds the money on an EVM chain and carries
///         the same rules as the Solana vault in core/src/vault:
///           - the owner is the only way out (withdraw);
///           - the agent has its own key, which can only trade through the
///             targets the guard allows, inside a daily limit, until a date;
///           - the agent key cannot change the owner, the guard, the limit or
///             its own lifetime;
///           - anyone holding either key can pause; only the owner can unpause.
interface IAetherVault {
    event AgentSet(address indexed key, uint64 validUntil);
    event AgentRevoked(address indexed key);
    event GuardSet(address indexed guard);
    event DailyLimitSet(uint256 weiPerDay);
    event Executed(address indexed key, address indexed target, bytes4 indexed selector, uint256 value);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event Paused(address indexed by);
    event Unpaused(address indexed by);

    error NotOwner();
    error NotAgent();
    error AgentExpired(uint64 validUntil);
    error OutsideFence(address target, bytes4 selector);
    error DailyLimitExceeded(uint256 wanted, uint256 left);
    error VaultPaused();

    // ---- reading ----

    function owner() external view returns (address);

    function guard() external view returns (IAetherGuard);

    /// @notice The agent's key and the time it stops working. Zero address: no agent.
    function agent() external view returns (address key, uint64 validUntil);

    /// @notice Native coin the agent may spend per UTC day, in wei.
    function dailyLimit() external view returns (uint256);

    function spentToday() external view returns (uint256);

    function paused() external view returns (bool);

    // ---- owner only ----

    function setAgent(address key, uint64 validUntil) external;

    function revokeAgent() external;

    function setGuard(IAetherGuard guard_) external;

    function setDailyLimit(uint256 weiPerDay) external;

    /// @notice The one way out. `token` is the zero address for the native coin.
    function withdraw(address token, address to, uint256 amount) external;

    function unpause() external;

    // ---- owner or agent ----

    function pause() external;

    // ---- agent only ----

    /// @notice One call into an allowed target. Refused when paused, when the
    ///         key has expired, when the guard says no, or when `value` would
    ///         pass the daily limit.
    function execute(address target, uint256 value, bytes calldata data) external returns (bytes memory result);
}
