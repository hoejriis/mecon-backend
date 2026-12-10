# Device-interface fixtures

`framing.json` is copied unchanged from hoejriis/mecon-firmware
(`docs/contract/fixtures/framing.json` @ 5a729ef6127869d404fdffd7e5e08ddbb72a87b5):
one interface message and the exact `0x7F` frames it splits into, with xid 5. The
frame codec tests use it as an independent byte fixture (it was not produced by
this repository's code).

`config_schema.recorded.json` and `config_schema_server.recorded.json` are copied unchanged
from hoejriis/mecon-firmware (`docs/contract/fixtures/`, last changed in
352762c7c259cfe061cb2b19358e2f32703b403e, identical on its `main` at
7f947bd8525d7c6f612e52f33e58bbc38ad4f4e2): every `config.schema` page of a Companion build
with Wi-Fi, and of Repeater and Room server builds with and without Wi-Fi, as the firmware's own
simulator recorded them. The simulated enrolment device (`sim/enrolPeer.ts`) answers
`config.schema` with these pages, so the enrolment driver's Wi-Fi step is tested against the
firmware's recorded shape and limits, not ones this repository wrote.

`device_id_binding.vectors.json` holds the three device id binding vectors of hoejriis/mecon-firmware
(`test/fixtures/deployment_authority_public_v1.json` @ 7eaa7a281ff4260cddb0da79fe2939d5ca3956e6:
`device_id_binding`, `device_id_binding_nonce` and `device_id_binding_foreign`, copied unchanged) and
the public keys they name. Their keys are the firmware's public test keys, derived from public labels
and valid nowhere. The Reader's binding check (`deviceIdBinding.ts`) must accept the first two and
refuse the foreign one, and the simulated enrolment device signs with the same `device node` test key.
