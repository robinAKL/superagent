/**
 * @superagent/room-protocol
 *
 * Pure protocol kernel for SuperAgent group collaboration (refactor plan §5 / §9).
 * Server and Link import these types and guards; this package has no I/O.
 */

export * from './types.js';
export * from './wake.js';
export * from './actions.js';
export * from './board.js';
export * from './mode.js';
export * from './discussion.js';
