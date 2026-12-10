// Two of the firmware's public test vectors (its authority contract, sections 3.4 and 3.5), as the firmware publishes them. The keys are
// test keys derived from public labels, "never valid anywhere" (see FIRMWARE_VECTOR_SEEDS in the reference). A check test verifies each
// against the reference's own message construction, so that the reference and the firmware agree on the bytes.

/** `device_id_binding_foreign`: a valid signature by another key (the firmware's `instance a`) over the device id of the firmware's `device node`: the signed bytes are the domain, 0x00, the device id and the signer's own key, with no nonce. A Backend that bound the id to the device's key must refuse it. */
export const DEVICE_ID_BINDING_FOREIGN = {
  device_id: '00112233445566778899aabbccddeeff',
  sig: 'hm1lYTpb990NmpETs6fu/zTUC0HkmbI5Efpv9+yfMEmoqcShH1veuII1VUwcvb51PBxHJDwCeMXJtwwEVdK1Bg==',
  signed_bytes_hex: '4d45434f4e2d44455649442d76310000112233445566778899aabbccddeeff0a4fd2193efbe65b1de067cfe0f653f1c7172d897dd9741de055779963397ea6',
};
/** `device_id_binding_nonce`: the `device node`'s own binding of the same device id for the nonce `r-7.nonce_A`. */
export const DEVICE_ID_BINDING_NONCE = {
  device_id: '00112233445566778899aabbccddeeff',
  nonce: 'r-7.nonce_A',
  sig: '6wfM1vPbP0d986+f+WnvrYDUaoBl69qpJKZm9DLTTREC8vz9AilKH4Ox3T1NSU1Nj8GHNiDx/zVo/2+99FNRDw==',
};
/** `uplink_result`: a signed result of `config.apply` as the `device node` sent it, stream `result`. */
export const UPLINK_RESULT = {
  wire: '{"v":1,"id":"r-1","status":"ok","result":{"complete":true},"op":"config.apply","job_id":1,"usig_boot":7,"usig_seq":13,"usig":"YnT/xY4gijYtrOwvQ8U6olAdOelH7g6b8mtwOsjJ6cpunuMQ9Vx6+N/IlcPn73CJhmKvyQj7oUbFuSSjtF+eCw=="}',
  signed_bytes_hex: '4d45434f4e2d55504c494e4b2d763100726573756c74007b2276223a312c226964223a22722d31222c22737461747573223a226f6b222c22726573756c74223a7b22636f6d706c657465223a747275657d2c226f70223a22636f6e6669672e6170706c79222c226a6f625f6964223a312c22757369675f626f6f74223a372c22757369675f736571223a31337d',
};
