#!/bin/bash
# Runs ON the bake instance (Ubuntu 24.04) as `ubuntu`. Node 22, as the Docker image uses.
set -euxo pipefail
export DEBIAN_FRONTEND=noninteractive
sudo apt-get update -y
sudo apt-get install -y ca-certificates curl git
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash -
sudo apt-get install -y nodejs
(cd ~/bake-src/salt-agent-sdk && npm ci --no-audit --no-fund)
(cd ~/bake-src/salt-mcp && npm ci --no-audit --no-fund)
rm -rf ~/bake-src
rm -f ~/.ssh/authorized_keys ~/.bash_history
sudo cloud-init clean --logs || true
echo BAKE_PROVISION_OK
