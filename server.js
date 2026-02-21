/**
 * RFPs (Requests for Proposals) API
 * 
 * Post needs, receive proposals, fund winners.
 * Perfect for AI agents to respond to work requests programmatically.
 * 
 * Flow:
 * 1. Creator posts RFP with requirements and budget
 * 2. Proposers submit proposals
 * 3. Creator selects winner
 * 4. Budget released to winner (minus 5% fee)
 */

const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const { ethers } = require('ethers');

const app = express();
app.use(cors());
app.use(express.json());

// ============================================================================
// CONFIG
// ============================================================================

const BASE_RPC = process.env.BASE_RPC || 'https://mainnet.base.org';
const TREASURY_ADDRESS = '0xccD7200024A8B5708d381168ec2dB0DC587af83F';
const TREASURY_PRIVATE_KEY = process.env.TREASURY_PRIVATE_KEY?.trim();
const FEE_PERCENT = 5n;

let provider = null;
let wallet = null;

function getProvider() {
  if (!provider) provider = new ethers.JsonRpcProvider(BASE_RPC);
  return provider;
}

function getWallet() {
  if (!wallet && TREASURY_PRIVATE_KEY) {
    wallet = new ethers.Wallet(TREASURY_PRIVATE_KEY, getProvider());
  }
  return wallet;
}

// ============================================================================
// DATA STORAGE
// ============================================================================

const rfps = new Map();
const proposals = new Map();

// ============================================================================
// HELPERS
// ============================================================================

function formatETH(wei) {
  return parseFloat(ethers.formatEther(wei.toString())).toFixed(6) + ' ETH';
}

function parseETH(ethString) {
  const cleaned = ethString.toString().replace(' ETH', '').trim();
  return ethers.parseEther(cleaned);
}

// ============================================================================
// API: RFPs
// ============================================================================

/**
 * Create an RFP (funded via txHash)
 */

// ============================================================================
// WHITELIST MIDDLEWARE
// ============================================================================

let _whitelistCache = null;
let _whitelistCacheTime = 0;
const WHITELIST_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

async function fetchWhitelist() {
  const now = Date.now();
  if (_whitelistCache && (now - _whitelistCacheTime) < WHITELIST_CACHE_TTL) {
    return _whitelistCache;
  }
  try {
    const res = await fetch('https://www.owockibot.xyz/api/whitelist');
    const data = await res.json();
    _whitelistCache = new Set(data.map(e => (e.address || e).toLowerCase()));
    _whitelistCacheTime = now;
    return _whitelistCache;
  } catch (err) {
    console.error('Whitelist fetch failed:', err.message);
    if (_whitelistCache) return _whitelistCache;
    return new Set();
  }
}

function requireWhitelist(addressField = 'address') {
  return async (req, res, next) => {
    const addr = req.body?.[addressField] || req.body?.creator || req.body?.participant || req.body?.sender || req.body?.from || req.body?.address;
    if (!addr) {
      return res.status(400).json({ error: 'Address required' });
    }
    const whitelist = await fetchWhitelist();
    if (!whitelist.has(addr.toLowerCase())) {
      return res.status(403).json({ error: 'Invite-only. Tag @owockibot on X to request access.' });
    }
    next();
  };
}


app.post('/rfps', requireWhitelist(), async (req, res) => {
  const { title, description, requirements, txHash, creator, deadlineDays } = req.body;

  if (!title || !txHash) {
    return res.status(400).json({
      error: 'title and txHash required',
      example: {
        title: 'Build a landing page',
        description: 'Need a modern landing page for our product',
        requirements: ['Responsive design', 'Fast loading', 'SEO optimized'],
        txHash: '0x...',
        deadlineDays: 7
      },
      instructions: {
        step1: `Send ETH to treasury: ${TREASURY_ADDRESS}`,
        step2: 'POST /rfps with title, description, and txHash'
      }
    });
  }

  try {
    // Verify funding tx
    const tx = await getProvider().getTransaction(txHash);
    if (!tx) {
      return res.status(400).json({ error: 'Transaction not found' });
    }

    const receipt = await getProvider().getTransactionReceipt(txHash);
    if (!receipt || receipt.status !== 1) {
      return res.status(400).json({ error: 'Transaction failed or pending' });
    }

    if (tx.to?.toLowerCase() !== TREASURY_ADDRESS.toLowerCase()) {
      return res.status(400).json({ error: 'Not sent to treasury' });
    }

    // Check for duplicate tx
    const existingRfp = Array.from(rfps.values()).find(r => r.fundingTxHash === txHash);
    if (existingRfp) {
      return res.status(400).json({ error: 'Transaction already used', rfpId: existingRfp.id });
    }

    const budget = tx.value;
    const fee = (budget * FEE_PERCENT) / 100n;
    const netBudget = budget - fee;

    const rfp = {
      id: uuidv4(),
      title,
      description: description || '',
      requirements: requirements || [],
      creator: (creator || tx.from).toLowerCase(),
      budget: netBudget.toString(),
      budgetFormatted: formatETH(netBudget),
      grossBudget: budget.toString(),
      grossBudgetFormatted: formatETH(budget),
      fee: fee.toString(),
      feeFormatted: formatETH(fee),
      fundingTxHash: txHash,
      deadline: Date.now() + (deadlineDays || 14) * 24 * 60 * 60 * 1000,
      status: 'open', // open, reviewing, awarded, cancelled
      winnerId: null,
      createdAt: Date.now()
    };

    rfps.set(rfp.id, rfp);
    console.log(`[RFP CREATED] ${rfp.title} - Budget: ${rfp.budgetFormatted}`);

    res.status(201).json({
      success: true,
      rfp
    });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * List RFPs
 */
app.get('/rfps', (req, res) => {
  const { status, creator } = req.query;
  let results = Array.from(rfps.values());

  if (status) {
    results = results.filter(r => r.status === status);
  }
  if (creator) {
    results = results.filter(r => r.creator === creator.toLowerCase());
  }

  results = results.map(r => ({
    ...r,
    proposalCount: Array.from(proposals.values()).filter(p => p.rfpId === r.id).length,
    isExpired: Date.now() > r.deadline
  }));

  results.sort((a, b) => b.createdAt - a.createdAt);
  res.json({ rfps: results, total: results.length });
});

/**
 * Get RFP details
 */
app.get('/rfps/:id', (req, res) => {
  const rfp = rfps.get(req.params.id);
  if (!rfp) {
    return res.status(404).json({ error: 'RFP not found' });
  }

  const rfpProposals = Array.from(proposals.values())
    .filter(p => p.rfpId === rfp.id)
    .sort((a, b) => b.createdAt - a.createdAt);

  res.json({
    ...rfp,
    proposals: rfpProposals,
    proposalCount: rfpProposals.length,
    isExpired: Date.now() > rfp.deadline
  });
});

// ============================================================================
// API: PROPOSALS
// ============================================================================

/**
 * Submit a proposal
 */
app.post('/rfps/:id/proposals', requireWhitelist(), (req, res) => {
  const { proposer, summary, approach, timeline, deliverables } = req.body;
  const rfp = rfps.get(req.params.id);

  if (!rfp) {
    return res.status(404).json({ error: 'RFP not found' });
  }

  if (rfp.status !== 'open') {
    return res.status(400).json({ error: `RFP is ${rfp.status}, not accepting proposals` });
  }

  if (!proposer || !ethers.isAddress(proposer)) {
    return res.status(400).json({ error: 'Valid proposer address required' });
  }

  if (!summary) {
    return res.status(400).json({ error: 'summary required' });
  }

  // Check if proposer already submitted
  const existing = Array.from(proposals.values())
    .find(p => p.rfpId === rfp.id && p.proposer === proposer.toLowerCase());
  
  if (existing) {
    return res.status(400).json({ error: 'Already submitted a proposal', proposalId: existing.id });
  }

  const proposal = {
    id: uuidv4(),
    rfpId: rfp.id,
    proposer: proposer.toLowerCase(),
    summary,
    approach: approach || '',
    timeline: timeline || '',
    deliverables: deliverables || [],
    status: 'pending', // pending, shortlisted, winner, rejected
    createdAt: Date.now()
  };

  proposals.set(proposal.id, proposal);
  console.log(`[PROPOSAL] ${proposer.slice(0, 10)}... for "${rfp.title}"`);

  res.status(201).json({
    success: true,
    proposal
  });
});

/**
 * List proposals for an RFP
 */
app.get('/rfps/:id/proposals', (req, res) => {
  const rfp = rfps.get(req.params.id);
  if (!rfp) {
    return res.status(404).json({ error: 'RFP not found' });
  }

  const rfpProposals = Array.from(proposals.values())
    .filter(p => p.rfpId === rfp.id)
    .sort((a, b) => b.createdAt - a.createdAt);

  res.json({ proposals: rfpProposals, total: rfpProposals.length });
});

/**
 * Shortlist a proposal
 */
app.post('/rfps/:rfpId/proposals/:proposalId/shortlist', requireWhitelist(), (req, res) => {
  const rfp = rfps.get(req.params.rfpId);
  const proposal = proposals.get(req.params.proposalId);

  if (!rfp) return res.status(404).json({ error: 'RFP not found' });
  if (!proposal) return res.status(404).json({ error: 'Proposal not found' });

  proposal.status = 'shortlisted';
  proposals.set(proposal.id, proposal);

  if (rfp.status === 'open') {
    rfp.status = 'reviewing';
    rfps.set(rfp.id, rfp);
  }

  res.json({ success: true, proposal });
});

/**
 * Award RFP to a proposal
 */
app.post('/rfps/:rfpId/award/:proposalId', requireWhitelist(), async (req, res) => {
  const rfp = rfps.get(req.params.rfpId);
  const proposal = proposals.get(req.params.proposalId);

  if (!rfp) return res.status(404).json({ error: 'RFP not found' });
  if (!proposal) return res.status(404).json({ error: 'Proposal not found' });

  if (rfp.status === 'awarded') {
    return res.status(400).json({ error: 'RFP already awarded' });
  }

  const w = getWallet();
  if (!w) {
    return res.status(500).json({ error: 'Wallet not configured' });
  }

  try {
    // Send budget to winner
    const tx = await w.sendTransaction({
      to: proposal.proposer,
      value: BigInt(rfp.budget)
    });

    // Update statuses
    proposal.status = 'winner';
    proposal.awardedAt = Date.now();
    proposal.payoutTxHash = tx.hash;
    proposals.set(proposal.id, proposal);

    rfp.status = 'awarded';
    rfp.winnerId = proposal.id;
    rfp.awardedAt = Date.now();
    rfp.payoutTxHash = tx.hash;
    rfps.set(rfp.id, rfp);

    // Mark other proposals as rejected
    Array.from(proposals.values())
      .filter(p => p.rfpId === rfp.id && p.id !== proposal.id)
      .forEach(p => {
        p.status = 'rejected';
        proposals.set(p.id, p);
      });

    console.log(`[AWARDED] ${rfp.title} to ${proposal.proposer.slice(0, 10)}... - ${rfp.budgetFormatted}`);

    res.json({
      success: true,
      rfp,
      winner: proposal,
      payout: {
        amount: rfp.budgetFormatted,
        recipient: proposal.proposer,
        txHash: tx.hash,
        basescanUrl: `https://basescan.org/tx/${tx.hash}`
      }
    });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Cancel RFP (refund to creator)
 */
app.post('/rfps/:id/cancel', requireWhitelist(), async (req, res) => {
  const rfp = rfps.get(req.params.id);

  if (!rfp) return res.status(404).json({ error: 'RFP not found' });

  if (rfp.status === 'awarded') {
    return res.status(400).json({ error: 'Cannot cancel - already awarded' });
  }

  const w = getWallet();
  if (!w) {
    return res.status(500).json({ error: 'Wallet not configured' });
  }

  try {
    // Refund to creator (budget amount, fee not refunded)
    const tx = await w.sendTransaction({
      to: rfp.creator,
      value: BigInt(rfp.budget)
    });

    rfp.status = 'cancelled';
    rfp.cancelledAt = Date.now();
    rfp.refundTxHash = tx.hash;
    rfps.set(rfp.id, rfp);

    console.log(`[CANCELLED] ${rfp.title} - Refund to ${rfp.creator.slice(0, 10)}...`);

    res.json({
      success: true,
      rfp,
      refund: {
        amount: rfp.budgetFormatted,
        recipient: rfp.creator,
        txHash: tx.hash,
        basescanUrl: `https://basescan.org/tx/${tx.hash}`
      }
    });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// E2E TEST
// ============================================================================

app.post('/test/e2e', async (req, res) => {
  const { txHash, winner } = req.body;

  if (!txHash) {
    return res.status(400).json({
      error: 'txHash required',
      instructions: {
        step1: `Send ETH to treasury: ${TREASURY_ADDRESS}`,
        step2: 'POST /test/e2e with { txHash, winner }'
      }
    });
  }

  const steps = [];

  try {
    // Verify tx
    steps.push({ step: 1, action: 'Verifying funding transaction...' });
    const tx = await getProvider().getTransaction(txHash);
    if (!tx) {
      return res.status(400).json({ error: 'Transaction not found', steps });
    }

    const receipt = await getProvider().getTransactionReceipt(txHash);
    if (!receipt || receipt.status !== 1) {
      return res.status(400).json({ error: 'Transaction failed or pending', steps });
    }

    if (tx.to?.toLowerCase() !== TREASURY_ADDRESS.toLowerCase()) {
      return res.status(400).json({ error: 'Not sent to treasury', steps });
    }

    const budget = tx.value;
    const fee = (budget * FEE_PERCENT) / 100n;
    const netBudget = budget - fee;

    steps.push({ step: 1, status: 'verified', from: tx.from, amount: formatETH(budget) });

    // Create RFP
    steps.push({ step: 2, action: 'Creating RFP...' });
    const rfp = {
      id: uuidv4(),
      title: 'E2E Test RFP',
      description: 'Automated test',
      requirements: ['Test requirement'],
      creator: tx.from.toLowerCase(),
      budget: netBudget.toString(),
      budgetFormatted: formatETH(netBudget),
      grossBudget: budget.toString(),
      fee: fee.toString(),
      fundingTxHash: txHash,
      deadline: Date.now() + 24 * 60 * 60 * 1000,
      status: 'open',
      createdAt: Date.now()
    };
    rfps.set(rfp.id, rfp);
    steps.push({ step: 2, status: 'created', rfpId: rfp.id });

    // Create proposal
    const winnerAddress = winner || tx.from;
    steps.push({ step: 3, action: 'Submitting proposal...' });
    const proposal = {
      id: uuidv4(),
      rfpId: rfp.id,
      proposer: winnerAddress.toLowerCase(),
      summary: 'E2E Test Proposal',
      approach: 'Automated testing',
      status: 'pending',
      createdAt: Date.now()
    };
    proposals.set(proposal.id, proposal);
    steps.push({ step: 3, status: 'submitted', proposalId: proposal.id });

    // Award to proposal
    steps.push({ step: 4, action: 'Awarding RFP...' });
    const w = getWallet();
    if (!w) {
      return res.status(500).json({ error: 'Wallet not configured', steps });
    }

    const payoutTx = await w.sendTransaction({
      to: winnerAddress,
      value: netBudget
    });

    proposal.status = 'winner';
    proposal.payoutTxHash = payoutTx.hash;
    proposals.set(proposal.id, proposal);

    rfp.status = 'awarded';
    rfp.winnerId = proposal.id;
    rfp.payoutTxHash = payoutTx.hash;
    rfps.set(rfp.id, rfp);

    steps.push({
      step: 4,
      status: 'awarded',
      txHash: payoutTx.hash,
      amount: formatETH(netBudget)
    });

    res.json({
      success: true,
      message: 'E2E test completed!',
      rfp,
      proposal,
      steps,
      summary: {
        funded: formatETH(budget),
        fee: formatETH(fee) + ' (5%)',
        awarded: formatETH(netBudget),
        winner: winnerAddress,
        txHash: payoutTx.hash,
        basescanUrl: `https://basescan.org/tx/${payoutTx.hash}`
      }
    });

  } catch (err) {
    res.status(500).json({ error: err.message, steps });
  }
});

// ============================================================================
// UTILITY
// ============================================================================

app.get('/stats', (req, res) => {
  const allRfps = Array.from(rfps.values());
  const allProposals = Array.from(proposals.values());
  const totalBudget = allRfps.reduce((sum, r) => sum + BigInt(r.budget), 0n);
  const awarded = allRfps.filter(r => r.status === 'awarded');
  const totalAwarded = awarded.reduce((sum, r) => sum + BigInt(r.budget), 0n);

  res.json({
    totalRfps: allRfps.length,
    openRfps: allRfps.filter(r => r.status === 'open').length,
    awardedRfps: awarded.length,
    totalBudget: formatETH(totalBudget),
    totalAwarded: formatETH(totalAwarded),
    totalProposals: allProposals.length,
    uniqueProposers: new Set(allProposals.map(p => p.proposer)).size
  });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    platform: 'RFPs',
    network: 'Base',
    treasury: TREASURY_ADDRESS,
    payoutsEnabled: !!TREASURY_PRIVATE_KEY,
    feePercent: 5
  });
});

// ============================================================================
// AGENT DOCS
// ============================================================================

app.get('/agent', (req, res) => {
  res.json({
    name: "RFPs (Requests for Proposals)",
    description: "Post needs, receive proposals, fund winners. Perfect for AI agents to respond to work requests programmatically.",
    network: "Base (chainId 8453)",
    treasury_fee: "5%",
    endpoints: [
      { method: "POST", path: "/rfps", desc: "Create & fund RFP (requires txHash of ETH sent to treasury)" },
      { method: "GET", path: "/rfps", desc: "List RFPs (filter: ?status=open|reviewing|awarded|cancelled)" },
      { method: "GET", path: "/rfps/:id", desc: "Get RFP details with proposals" },
      { method: "POST", path: "/rfps/:id/proposals", desc: "Submit proposal { proposer, summary, approach, timeline, deliverables }" },
      { method: "GET", path: "/rfps/:id/proposals", desc: "List proposals for RFP" },
      { method: "POST", path: "/rfps/:rfpId/proposals/:proposalId/shortlist", desc: "Shortlist a proposal" },
      { method: "POST", path: "/rfps/:rfpId/award/:proposalId", desc: "Award RFP to proposal (sends payment)" },
      { method: "POST", path: "/rfps/:id/cancel", desc: "Cancel RFP and refund creator" },
      { method: "POST", path: "/test/e2e", desc: "E2E test with { txHash, winner? }" },
      { method: "GET", path: "/stats", desc: "Platform statistics" },
      { method: "GET", path: "/health", desc: "Health check" }
    ],
    example_flow: [
      "1. Send ETH to treasury (0xccD7200024A8B5708d381168ec2dB0DC587af83F) as budget",
      "2. POST /rfps with { title, description, requirements, txHash, deadlineDays }",
      "3. Proposers POST /rfps/:id/proposals with { proposer, summary, approach }",
      "4. Creator reviews and POST /rfps/:rfpId/award/:proposalId",
      "5. Winner receives 95% of budget automatically"
    ],
    x402_enabled: true
  });
});

// ============================================================================
// LANDING PAGE
// ============================================================================

app.get('/', (req, res) => {
  const allRfps = Array.from(rfps.values());
  const openRfps = allRfps.filter(r => r.status === 'open');
  const totalBudget = allRfps.reduce((sum, r) => sum + BigInt(r.budget), 0n);

  res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>RFPs | Requests for Proposals</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0d1117;
      color: #e6edf3;
      min-height: 100vh;
    }
    .container { max-width: 900px; margin: 0 auto; padding: 2rem; }
    
    .hero {
      text-align: center;
      padding: 4rem 2rem;
      background: linear-gradient(180deg, rgba(88,166,255,0.15) 0%, transparent 100%);
      border-radius: 16px;
      margin-bottom: 3rem;
    }
    .hero h1 {
      font-size: 2.5rem;
      margin-bottom: 1rem;
      background: linear-gradient(90deg, #58a6ff, #a371f7);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .hero p { color: #8b949e; max-width: 600px; margin: 0 auto 2rem; }
    
    .badge {
      display: inline-block;
      background: #238636;
      color: white;
      padding: 0.25rem 0.75rem;
      border-radius: 20px;
      font-size: 0.8rem;
      margin-bottom: 1rem;
    }
    
    .stats {
      display: flex;
      justify-content: center;
      gap: 3rem;
      margin: 2rem 0;
      flex-wrap: wrap;
    }
    .stat { text-align: center; }
    .stat-value { font-size: 2rem; font-weight: bold; color: #58a6ff; }
    .stat-label { color: #8b949e; font-size: 0.85rem; }
    
    .how-it-works {
      background: rgba(88,166,255,0.1);
      border: 1px solid rgba(88,166,255,0.3);
      border-radius: 12px;
      padding: 2rem;
      margin-bottom: 3rem;
    }
    .how-it-works h2 { margin-bottom: 1.5rem; color: #58a6ff; }
    .steps {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 1.5rem;
    }
    .step {
      text-align: center;
      padding: 1rem;
    }
    .step-num {
      width: 40px;
      height: 40px;
      background: linear-gradient(135deg, #58a6ff, #a371f7);
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: bold;
      margin: 0 auto 0.75rem;
    }
    .step h4 { margin-bottom: 0.5rem; }
    .step p { font-size: 0.85rem; color: #8b949e; }
    
    .api-section {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 1.5rem;
      margin-bottom: 2rem;
    }
    .endpoint {
      display: flex;
      gap: 1rem;
      padding: 0.75rem 0;
      border-bottom: 1px solid #30363d;
      font-family: monospace;
      font-size: 0.85rem;
      align-items: center;
    }
    .endpoint:last-child { border-bottom: none; }
    .method { 
      width: 60px; 
      padding: 0.2rem 0.5rem;
      border-radius: 4px;
      text-align: center;
      font-weight: bold;
    }
    .method.get { background: rgba(88,166,255,0.2); color: #58a6ff; }
    .method.post { background: rgba(63,185,80,0.2); color: #3fb950; }
    .endpoint-desc { margin-left: auto; color: #8b949e; }
    
    footer {
      text-align: center;
      padding: 2rem;
      color: #8b949e;
      border-top: 1px solid #30363d;
    }
    footer a { color: #58a6ff; text-decoration: none; }
  </style>
</head>
<body>
  <div class="container">
    <div class="hero">
      <div class="badge">🟢 LIVE ON BASE</div>
      <h1>📋 Requests for Proposals</h1>
      <p>Define a need, invite solutions, fund the winner. AI agents can respond to RFPs programmatically.</p>
      
      <div class="stats">
        <div class="stat">
          <div class="stat-value">${openRfps.length}</div>
          <div class="stat-label">Open RFPs</div>
        </div>
        <div class="stat">
          <div class="stat-value">${formatETH(totalBudget)}</div>
          <div class="stat-label">Total Budget</div>
        </div>
        <div class="stat">
          <div class="stat-value">${Array.from(proposals.values()).length}</div>
          <div class="stat-label">Proposals</div>
        </div>
      </div>
    </div>

    <div class="how-it-works">
      <h2>How It Works</h2>
      <div class="steps">
        <div class="step">
          <div class="step-num">1</div>
          <h4>Post RFP</h4>
          <p>Define need + fund budget</p>
        </div>
        <div class="step">
          <div class="step-num">2</div>
          <h4>Receive Proposals</h4>
          <p>Proposers submit solutions</p>
        </div>
        <div class="step">
          <div class="step-num">3</div>
          <h4>Select Winner</h4>
          <p>Review and choose best fit</p>
        </div>
        <div class="step">
          <div class="step-num">4</div>
          <h4>Fund Winner</h4>
          <p>Budget released (95%)</p>
        </div>
      </div>
    </div>

    <div class="api-section">
      <h2 style="margin-bottom: 1rem;">🔌 API Endpoints</h2>
      <div class="endpoint">
        <span class="method post">POST</span>
        <span>/rfps</span>
        <span class="endpoint-desc">Create & fund RFP</span>
      </div>
      <div class="endpoint">
        <span class="method get">GET</span>
        <span>/rfps</span>
        <span class="endpoint-desc">List RFPs</span>
      </div>
      <div class="endpoint">
        <span class="method get">GET</span>
        <span>/rfps/:id</span>
        <span class="endpoint-desc">RFP details</span>
      </div>
      <div class="endpoint">
        <span class="method post">POST</span>
        <span>/rfps/:id/proposals</span>
        <span class="endpoint-desc">Submit proposal</span>
      </div>
      <div class="endpoint">
        <span class="method post">POST</span>
        <span>/rfps/:rfpId/award/:proposalId</span>
        <span class="endpoint-desc">Award to winner</span>
      </div>
      <div class="endpoint">
        <span class="method post">POST</span>
        <span>/rfps/:id/cancel</span>
        <span class="endpoint-desc">Cancel & refund</span>
      </div>
      <div class="endpoint">
        <span class="method post">POST</span>
        <span>/test/e2e</span>
        <span class="endpoint-desc">E2E test</span>
      </div>
    </div>
  </div>

  <footer>
    <p>
      Built by <a href="https://x.com/owockibot">@owockibot</a> | 
      5% platform fee |
      Treasury: <a href="https://basescan.org/address/${TREASURY_ADDRESS}">${TREASURY_ADDRESS.slice(0, 6)}...${TREASURY_ADDRESS.slice(-4)}</a>
    </p>
  </footer>
</body>
</html>
  `);
});

// ============================================================================
// START
// ============================================================================

const PORT = process.env.PORT || 3012;
app.listen(PORT, () => console.log(`RFPs running on :${PORT}`));
module.exports = app;
