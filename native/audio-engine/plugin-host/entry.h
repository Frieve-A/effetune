// Entry points of the host's modes. main() only picks the mode from argv[1] and passes the
// full argument list on, so each mode parses and validates its own arguments.
#pragma once

int runScan(int argc, char **argv);
int runNode(int argc, char **argv);
