# remote-run profile: salt-mcp's file tests and the large-file memory measurement on a disposable EC2 machine.
#   ~/.claude/remote-run/remote-run run scripts/remote-run/profile.sh
# Ships the committed HEAD of the checkout this file is in, and salt-agent-sdk at the commit in sdk.ref.
MCP="$(git -C "$PROFILE_DIR" rev-parse --show-toplevel)"
WS="$(dirname "$(dirname "$(git -C "$PROFILE_DIR" rev-parse --path-format=absolute --git-common-dir)")")"
PROFILE=salt-mcp
PROJECT=salt
REPOS=("salt-mcp=$MCP" "salt-agent-sdk=$WS/salt-agent-sdk")
REF_NAMES+=(salt-agent-sdk); REF_VALS+=("$(tr -d '[:space:]' < "$MCP/sdk.ref")")

INSTANCE_TYPES=(c7i.2xlarge c6i.2xlarge c7a.2xlarge c5.2xlarge)
ROOT_GB=30
MAX_MINUTES=30

BAKE_SCRIPT=bake.sh
PREP_SCRIPT=prep.sh
SECRET_FILES=()   # nothing real is copied: the tests run against an in-process fake Salt

STEP_NAMES=(install test memory)
STEP_GROUPS=("all=install test memory")
STEP_install_DIR='$HOME/work/salt-mcp'
STEP_install_CMD='(cd ../salt-agent-sdk && npm ci --no-audit --no-fund && npm pack --silent --pack-destination /tmp) && npm ci --no-audit --no-fund && npm install --no-save --no-audit --no-fund /tmp/salt-agent-sdk-*.tgz'
STEP_test_DIR='$HOME/work/salt-mcp'; STEP_test_NEEDS="install"
STEP_test_CMD='node --import ./tests/support/cleanup-tmp.mjs --test tests/large-files.test.mjs tests/me-tools.test.mjs tests/me-cli.test.mjs tests/me-crypto.test.mjs tests/annotations.test.mjs tests/readme-tools.test.mjs tests/room-tools.test.mjs'
STEP_test_PASS='# fail 0'
STEP_memory_DIR='$HOME/work/salt-mcp'; STEP_memory_NEEDS="test"
STEP_memory_CMD='node tests/support/large-file-memory.mjs 1024'
STEP_memory_PASS='MEMORY_OK'
