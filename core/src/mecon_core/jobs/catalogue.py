"""The device dispatch catalogue (contracts/device-dispatch/v1/schemas/catalogue.json), as the core carries it.

The runtime image has no ``contracts/`` tree, so the core keeps its own copy; ``tests/test_jobs_lifecycle_cases.py``
fails when it differs from the contract's file. A real catalogue adds ops by pull request, to both.
"""
from __future__ import annotations

import json

CATALOGUE: dict = json.loads(r"""
{
  "catalogue_version": "1.0.0-draft.4",
  "description": "The typed commands a Backend may sign for a device. A synthetic subset: a real catalogue adds ops by pull request. Internal ops are signed by the Backend itself and cannot be requested by a caller. cancellable_states lists the device job states in which a job.cancel still has something to cancel. status_read names the internal read the Backend uses to ask the device about a job of that op. relay is true when the op may be delivered over a lora_relay route: an op opts in, and a radio send of its own, a write the synthetic catalogue cannot tell from a write-only setting, a contact write and a message read do not. job.get and job.cancel do: the firmware relays them, and a job's owed result is fetched with job.get over any path. relay_roles lists the device roles that may carry a lora_relay delivery as its gateway.",
  "relay_roles": [
    "companion"
  ],
  "ops": [
    {
      "op": "contact.put",
      "roles": [
        "companion"
      ],
      "changes_state": true,
      "internal": false,
      "relay": false,
      "args": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "contact_ref",
          "name"
        ],
        "properties": {
          "contact_ref": {
            "type": "string",
            "pattern": "^[a-z0-9_-]{1,32}$"
          },
          "name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 32
          }
        }
      },
      "cancellable_states": [
        "accepted",
        "awaiting-confirm"
      ],
      "status_read": "job.get"
    },
    {
      "op": "contact.remove",
      "roles": [
        "companion"
      ],
      "changes_state": true,
      "internal": false,
      "relay": false,
      "args": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "contact_ref"
        ],
        "properties": {
          "contact_ref": {
            "type": "string",
            "pattern": "^[a-z0-9_-]{1,32}$"
          }
        }
      },
      "cancellable_states": [
        "accepted",
        "awaiting-confirm"
      ],
      "status_read": "job.get"
    },
    {
      "op": "message.send",
      "roles": [
        "companion"
      ],
      "changes_state": true,
      "internal": false,
      "relay": false,
      "args": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "kind",
          "target",
          "text"
        ],
        "properties": {
          "kind": {
            "enum": [
              "direct",
              "channel"
            ]
          },
          "target": {
            "type": "string",
            "pattern": "^[a-z0-9_-]{1,32}$"
          },
          "text": {
            "type": "string",
            "minLength": 1,
            "maxLength": 160
          }
        }
      },
      "cancellable_states": [],
      "status_read": "message.get"
    },
    {
      "op": "packet.transmit",
      "roles": [
        "companion",
        "repeater"
      ],
      "changes_state": true,
      "internal": false,
      "relay": false,
      "args": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "packet_hex"
        ],
        "properties": {
          "packet_hex": {
            "type": "string",
            "pattern": "^([0-9a-f]{2}){2,184}$"
          }
        }
      },
      "cancellable_states": [
        "accepted"
      ],
      "status_read": "job.get"
    },
    {
      "op": "config.apply",
      "roles": [
        "companion",
        "repeater"
      ],
      "changes_state": true,
      "internal": false,
      "relay": false,
      "args": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "settings"
        ],
        "properties": {
          "settings": {
            "type": "object",
            "minProperties": 1,
            "maxProperties": 16,
            "propertyNames": {
              "pattern": "^[a-z][a-z0-9_]{0,31}$"
            },
            "additionalProperties": {
              "type": [
                "string",
                "number",
                "boolean"
              ]
            }
          }
        }
      },
      "cancellable_states": [
        "accepted",
        "awaiting-confirm"
      ],
      "status_read": "job.get"
    },
    {
      "op": "job.cancel",
      "roles": [
        "companion",
        "repeater"
      ],
      "changes_state": true,
      "internal": true,
      "relay": true,
      "args": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "target_job_number"
        ],
        "properties": {
          "target_job_number": {
            "type": "integer",
            "minimum": 1,
            "maximum": 4294967295
          }
        }
      },
      "cancellable_states": [],
      "status_read": null
    },
    {
      "op": "job.get",
      "roles": [
        "companion",
        "repeater"
      ],
      "changes_state": false,
      "internal": true,
      "relay": true,
      "args": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "target_job_number"
        ],
        "properties": {
          "target_job_number": {
            "type": "integer",
            "minimum": 1,
            "maximum": 4294967295
          }
        }
      },
      "cancellable_states": [],
      "description": "A plain read of a job on the device. It carries no job number of its own and no signature-bound job id, and takes no place in the job number sequence; target_job_number names the job it reads.",
      "status_read": null
    },
    {
      "op": "message.get",
      "roles": [
        "companion"
      ],
      "changes_state": false,
      "internal": true,
      "relay": false,
      "cancellable_states": [],
      "status_read": null,
      "description": "A plain read of a message on the device. A message is not a job: the device keeps it in a separate table of 8 slots held in RAM, and a job.get for it always answers unknown-job. It carries no job number and takes no place in the job number sequence. It answers the entry's state with the device epoch, or, when the entry is not found, the state unknown with the current epoch: an evicted entry, one lost to a reboot and one never sent look the same.",
      "args": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "message"
        ],
        "properties": {
          "message": {
            "type": "string",
            "pattern": "^msg_[1-9][0-9]*$"
          }
        }
      }
    },
    {
      "op": "device.reboot",
      "roles": [
        "companion",
        "repeater"
      ],
      "changes_state": true,
      "internal": false,
      "relay": true,
      "args": {
        "type": "object",
        "additionalProperties": false,
        "required": [],
        "properties": {}
      },
      "cancellable_states": [],
      "status_read": "job.get",
      "description": "Restarts the device. It may go over a lora_relay route. The first answer after a boot is slow."
    },
    {
      "op": "status.get",
      "roles": [
        "companion",
        "repeater"
      ],
      "changes_state": false,
      "internal": false,
      "relay": true,
      "args": {
        "type": "object",
        "additionalProperties": false,
        "required": [],
        "properties": {}
      },
      "cancellable_states": [],
      "status_read": "job.get",
      "description": "A plain read of the device status. It may go over a lora_relay route."
    },
    {
      "op": "link.reset",
      "roles": [
        "companion",
        "repeater"
      ],
      "changes_state": true,
      "internal": false,
      "relay": true,
      "args": {
        "type": "object",
        "additionalProperties": false,
        "required": [],
        "properties": {}
      },
      "cancellable_states": [],
      "status_read": "job.get",
      "description": "The connectivity reset that does not reboot the device: a placeholder name until the firmware names the op. It may go over a lora_relay route."
    },
    {
      "op": "rf.request",
      "roles": [
        "companion"
      ],
      "changes_state": true,
      "internal": true,
      "relay": false,
      "cancellable_states": [],
      "status_read": null,
      "description": "The gateway's half of a lora_relay delivery: the Backend signs it for the gateway, with a request id and a job number of the gateway's own, and message is the target's signed request, byte for byte as it was stored. The gateway transmits it to the node key in to and reads nothing of it. Its answer is a relay answer (README section 7.5), never a device result. A caller cannot request it, and it is not relayed itself.",
      "args": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "to",
          "message"
        ],
        "properties": {
          "to": {
            "type": "string",
            "pattern": "^[0-9a-f]{64}$"
          },
          "message": {
            "type": "string",
            "minLength": 1,
            "maxLength": 1024
          }
        }
      }
    }
  ]
}
""")

OPS: dict[str, dict] = {o["op"]: o for o in CATALOGUE["ops"]}
