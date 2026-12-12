# Firmware fixtures

`deployment_authority_public_v1.json` is copied unchanged from hoejriis/mecon-firmware
(`test/fixtures/deployment_authority_public_v1.json`, fetched at fc7ae485efff1a8a382a0335022c50baabc47fec, where it was
last changed in d1e4954adb608ecd41483cd20e5bf5cdd63bbb98; sha256
`f9521116b825962958bcb45d8bb85b9de4b1117c626d8c10bd9363bab655c73b`). It holds the public test vectors of the
firmware's management authority contract v1 (`docs/contract/AUTHORITY.md`). Its keys are the firmware's public test
keys, derived from public labels and valid nowhere.

`tests/test_jobs_signer.py` reproduces its `iface_request` vector byte for byte (the signed bytes and the `wire`
string) from the `instance b` seed, so the core's request signer is checked against bytes this repository did not
produce. Do not edit the file: a change to it is a new copy from the firmware, with its commit noted here.
