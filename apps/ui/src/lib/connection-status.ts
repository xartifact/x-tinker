type Receipt = {
  verifiedAt: string | null;
  secretChanged?: boolean;
  secretAvailable?: boolean;
};

export function connectionStatus(receipt: Receipt) {
  if (receipt.secretAvailable === false) return "connectionSecretUnavailable";
  if (receipt.secretChanged) return "connectionSecretChanged";
  return receipt.verifiedAt ? "connectionVerified" : "connectionAwaiting";
}

export function connectionSummary(receipts: Receipt[]) {
  const states = receipts.map(connectionStatus);
  const total = states.length;
  const verified = states.filter(state => state === "connectionVerified").length;
  const status = !total ? "connectionUnbound"
    : states.includes("connectionSecretUnavailable") ? "connectionSecretUnavailable"
    : states.includes("connectionSecretChanged") ? "connectionSecretChanged"
    : verified === total ? "connectionVerified" : "connectionAwaiting";
  return { total, verified, status } as const;
}
