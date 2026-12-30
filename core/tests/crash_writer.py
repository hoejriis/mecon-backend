"""Run by the process tests as its own process: start a core on DATA_DIR and write rows through its writer as fast as
it can, printing each row's number once its commit has returned, until it is killed."""
import os
import sys

from mecon_core.config import Config
from mecon_core.service import Core

data = sys.argv[1]
core = Core(Config(data_dir=data, backup_dir=os.path.join(data, "backups"))).open()
w = core.writers["core"]
w.call(lambda c: c.execute("CREATE TABLE IF NOT EXISTS crash_rows (i INTEGER PRIMARY KEY, pad BLOB NOT NULL)"))
i = 0
while True:
    i += 1
    w.call(lambda c, i=i: c.execute("INSERT INTO crash_rows VALUES (?, randomblob(3000))", (i,)))
    print(i, flush=True)
