# Architecture Overview

The diff engine normalizes input lines using the configured comparison rules.
A new preprocessing stage validates manual alignment ranges before diffing.
Another newly inserted note explains the worker memory budget.
Each strategy computes an edit script independently of UI state.
Modified lines inside replace blocks are paired by monotonic similarity.
Results carry timing and algorithm diagnostics for bug reports.

## Next Steps
