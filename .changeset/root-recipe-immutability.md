---
"@idsh/host-broker": patch
---

Snapshot the approved root surface outside the writable build clone and restore it after the source-controlled package scripts run and before Docker reads the recipe; resolve `deploy.source` root changes in an isolated temporary clone (using the checkout's origin URL, with relative local paths resolved against the checkout, and the global gcb Git configuration, and clearing inherited Git repository/object-location variables) so preview fetches do not write into the deployment checkout.
