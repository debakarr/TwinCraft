# Architecture Overview

The diff engine normalizes input lines using the active comparison rules.
Each strategy computes an edit script without depending on UI state.
Modified lines inside replace blocks are paired by textual similarity.
Results carry timing and algorithm diagnostics for bug reports.

## Next Steps
