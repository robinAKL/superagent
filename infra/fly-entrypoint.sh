#!/bin/sh
# Fly's identity socket is root-only and recreated on every boot. Open it to the app's own group, then give up
# root for good before starting the app.
set -eu
if [ -S /.fly/api ]; then
  chgrp node /.fly/api
  chmod 0770 /.fly/api
fi
export HOME=/home/node
exec setpriv --reuid=node --regid=node --init-groups --inh-caps=-all --no-new-privs "$@"
