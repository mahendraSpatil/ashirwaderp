/**
 * Optional public-blockchain anchoring (any EVM chain; Polygon Amoy testnet by default).
 *
 * Set in backend/.env to enable:
 *   CHAIN_RPC_URL=https://rpc-amoy.polygon.technology
 *   CHAIN_PRIVATE_KEY=0x...            (a testnet wallet funded from a faucet — never a real-money key)
 *   CHAIN_EXPLORER_TX_URL=https://amoy.polygonscan.com/tx/   (optional)
 *
 * The Merkle root is written into the `data` field of a zero-value transaction the wallet sends to
 * itself, so no smart contract is needed and anyone can read it on the block explorer.
 */

const TAG = 'ASHIRWAD-LEDGER';

export function chainConfig() {
  const rpcUrl = process.env.CHAIN_RPC_URL;
  const privateKey = process.env.CHAIN_PRIVATE_KEY;
  return {
    enabled: Boolean(rpcUrl && privateKey),
    rpcUrl,
    privateKey,
    explorerTxUrl: process.env.CHAIN_EXPLORER_TX_URL || 'https://amoy.polygonscan.com/tx/',
  };
}

export function encodeAnchorPayload(root, { fromBlock, toBlock }) {
  return `${TAG}|${fromBlock}-${toBlock}|${root}`;
}

async function loadEthers() {
  try {
    return await import('ethers');
  } catch {
    throw new Error('The "ethers" package is not installed. Run: cd backend && npm install');
  }
}

export async function anchorOnChain(root, range) {
  const cfg = chainConfig();
  if (!cfg.enabled) throw new Error('Chain anchoring is not configured');
  const { ethers } = await loadEthers();
  const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
  const wallet = new ethers.Wallet(cfg.privateKey, provider);
  const network = await provider.getNetwork();

  const tx = await wallet.sendTransaction({
    to: wallet.address,
    value: 0n,
    data: ethers.hexlify(ethers.toUtf8Bytes(encodeAnchorPayload(root, range))),
  });
  // Wait for one confirmation, but don't hold the request forever.
  await Promise.race([tx.wait(1), new Promise((r) => setTimeout(r, 60_000))]);

  return {
    network: network.name === 'unknown' ? `chain-${network.chainId}` : network.name,
    chainId: Number(network.chainId),
    txHash: tx.hash,
    explorerUrl: cfg.explorerTxUrl + tx.hash,
  };
}

/** Re-read an anchor transaction from the chain and check it still carries the stored root. */
export async function verifyAnchorOnChain(anchor) {
  const cfg = chainConfig();
  if (!anchor?.txHash) return { checked: false, reason: 'Anchor was recorded locally only' };
  if (!cfg.rpcUrl) return { checked: false, reason: 'CHAIN_RPC_URL is not configured' };
  const { ethers } = await loadEthers();
  const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
  const tx = await provider.getTransaction(anchor.txHash);
  if (!tx) return { checked: true, onChain: false, reason: 'Transaction not found on chain' };
  const payload = ethers.toUtf8String(tx.data);
  const expected = encodeAnchorPayload(anchor.merkleRoot, anchor);
  const receipt = await provider.getTransactionReceipt(anchor.txHash);
  return {
    checked: true,
    onChain: payload === expected,
    confirmed: Boolean(receipt && receipt.status === 1),
    blockNumber: receipt?.blockNumber ?? null,
    payload,
  };
}
