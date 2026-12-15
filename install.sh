#!/usr/bin/env bash
# Install or update Yuki: sudo ./install.sh   (see README.md; options: --help)
exec "$(cd "$(dirname "$0")" && pwd)/deploy/install.sh" "$@"
