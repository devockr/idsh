---
"@idsh/host-broker": patch
---

Snapshot the approved root surface outside the writable build clone and restore it after the source-controlled package scripts run and before Docker reads the recipe; resolve `deploy.source` root changes in an isolated temporary clone (carrying the checkout's effective `core.sshCommand` and working directory, and clearing inherited Git repository/object-location variables) so preview fetches do not write into the deployment checkout.
