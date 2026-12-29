#!/usr/bin/env bash
# Start-WaxFrame.command
#
# Opens WaxFrame on Mac and Linux. If a newer release is out it is installed
# first; offline, or if the update cannot run, the installed version opens.
# Double-click in Finder, or run: bash Start-WaxFrame.command
#
# This is only a launcher for Update-WaxFrame.command --start, which does the
# work.
exec bash "$(cd "$(dirname "$0")" && pwd)/Update-WaxFrame.command" --start
