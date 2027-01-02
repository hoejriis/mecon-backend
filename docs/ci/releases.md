# Releases

`.github/workflows/auto-tag.yml` runs every 30 minutes (and on demand) and calls `scripts/release_next.py tag`. It
creates a tag only when all of these hold:

- the newest `gate` status of `main`'s head is success;
- there are commits since the last tag;
- the last tag is at least two hours old.

The version is the last tag with its third number raised by one. A commit trailer `Release-As: X.Y.Z` with the last
tag's X.Y and a higher third number sets it instead. The annotated tag `vX.Y.Z` is pushed with a release deploy key,
because a push made with a workflow's own token starts no workflow on this forge. With no key configured the job only
reports its decision. `.github/workflows/release.yml` publishes on the tag.
