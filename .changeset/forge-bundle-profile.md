---
"@idsh/image": patch
---

Enable dsh's official change-request bundle in the baked profile instead of installing a separate pinned copy; dsh already ships that optional bundle, so the image no longer carries a duplicate dependency or Renovate pin.
