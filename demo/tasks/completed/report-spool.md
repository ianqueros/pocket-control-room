# Queue backup reports when Pocket is unreachable

Demo task.

## Why

A backup that runs while the network is down loses its report, and Pocket then alerts on a backup that succeeded.

## Change

Backup hooks make one short attempt. On failure they keep the original JSON in a root-only spool. A timer sends the oldest report first and deletes it only after Pocket accepts it.

## Done when

A report sent during an outage arrives after it, with its original run times. Result in `report-spool-result.md`.
