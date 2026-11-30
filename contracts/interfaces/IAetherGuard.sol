// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @title IAetherGuard
/// @notice PLACEHOLDER. An interface only: there is no implementation, nothing
///         is deployed and nothing has been audited. Names and shapes may change.
///
///         The guard is the list of things a vault's agent key may call: which
///         contracts (routers, launchpads) and which functions on them. A vault
///         asks its guard before every call the agent makes. Only the vault's
///         owner can change the list. The agent key never can.
interface IAetherGuard {
    /// @notice A target and function was added to, or removed from, a vault's list.
    event AllowedSet(address indexed vault, address indexed target, bytes4 indexed selector, bool allowed);

    /// @notice The caller is not the owner of the vault it tried to change.
    error NotVaultOwner();

    /// @notice Whether `vault`'s agent may call `selector` on `target`.
    function isAllowed(address vault, address target, bytes4 selector) external view returns (bool);

    /// @notice The full check a vault runs before an agent call. Reverts or
    ///         returns false when the call is outside the fence. An
    ///         implementation is expected to refuse token approvals and
    ///         transfers to addresses that are not on the list.
    function check(address vault, address target, uint256 value, bytes calldata data) external view returns (bool ok);

    /// @notice Owner of `vault` only: allow or disallow one function on one target.
    function setAllowed(address vault, address target, bytes4 selector, bool allowed) external;
}
