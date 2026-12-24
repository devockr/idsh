---
"@idsh/host-broker": patch
---

Give `gcb.update`'s detached checkout the same 60-second transfer budget as the fetch and include both transfers in the operation deadline, so a partial clone that lazily fetches during checkout does not fail at the default 10-second command timeout.
