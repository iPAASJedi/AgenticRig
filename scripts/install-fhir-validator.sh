#!/usr/bin/env bash
# Download the official HL7 FHIR validator (validator_cli.jar) for the fhir-r4 sensor.
# Source: https://github.com/hapifhir/org.hl7.fhir.core/releases (linked from hl7.org/fhir/R4/downloads.html)
# Usage: scripts/install-fhir-validator.sh [target-dir]    (default ~/.agenticrig/tools)
set -euo pipefail
DIR="${1:-$HOME/.agenticrig/tools}"
URL="https://github.com/hapifhir/org.hl7.fhir.core/releases/latest/download/validator_cli.jar"

if ! command -v java >/dev/null 2>&1; then
  echo "Java 11 or later is required (for example: brew install openjdk@17)." >&2
  exit 1
fi
mkdir -p "$DIR"
echo "Downloading $URL"
curl -fL --retry 3 -o "$DIR/validator_cli.jar.part" "$URL"
mv "$DIR/validator_cli.jar.part" "$DIR/validator_cli.jar"
java -jar "$DIR/validator_cli.jar" -help >/dev/null 2>&1 || { echo "The downloaded jar did not run." >&2; exit 1; }
echo
echo "Installed $DIR/validator_cli.jar. Add to AgenticRig's .env:"
echo "  FHIR_VALIDATOR_JAR=$DIR/validator_cli.jar"
echo "  # FHIR_TX=n/a        # offline: skip terminology checks (default terminology server is tx.fhir.org)"
echo "Then check with: npm run agenticrig -- doctor"
