import { useState, useEffect, type FormEvent } from 'react';
import './index.css';

// Using Vite env vars if available, fallback to localhost
const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:3000';

// Seeded fixture address from src/fixtures.ts (ALICE)
const DEFAULT_SEEDED_ADDRESS = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

interface TokenSummary {
  contractId: string;
  displayTotalReceived: string;
  displayTotalSent: string;
  displayNetFlow: string;
  txCount: number;
}

interface SummaryResponse {
  address: string;
  tokens: TokenSummary[];
}

interface Transfer {
  id: number;
  contractId: string;
  eventType: string;
  fromAddress: string | null;
  toAddress: string | null;
  displayAmount: string;
  ledgerClosedAt: string;
  txHash: string;
  direction: 'incoming' | 'outgoing';
}

interface TransfersResponse {
  total?: number;
  hasMore?: boolean;
  nextCursor?: string | number | null;
  transfers: Transfer[];
}

const parseErrorMessage = async (res: Response, fallback: string): Promise<string> => {
  try {
    const data = await res.json();
    if (data?.error && typeof data.error === 'string') return data.error;
    if (data?.message && typeof data.message === 'string') return data.message;
  } catch {
    // Non-JSON error payload
  }
  return `${fallback} (HTTP ${res.status})`;
};

function App() {
  const [address, setAddress] = useState(DEFAULT_SEEDED_ADDRESS);
  const [summary, setSummary] = useState<SummaryResponse | null>(null);
  const [transfers, setTransfers] = useState<TransfersResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchData = async (targetAddress: string) => {
    if (!targetAddress) return;
    setLoading(true);
    setError(null);
    try {
      const [summaryRes, transfersRes] = await Promise.all([
        fetch(`${API_URL}/summary/${targetAddress}`),
        fetch(`${API_URL}/transfers/address/${targetAddress}?limit=10`)
      ]);

      if (!summaryRes.ok) {
        const errorText = await parseErrorMessage(summaryRes, 'Failed to fetch summary');
        throw new Error(errorText);
      }
      if (!transfersRes.ok) {
        const errorText = await parseErrorMessage(transfersRes, 'Failed to fetch transfers');
        throw new Error(errorText);
      }

      const summaryData: SummaryResponse = await summaryRes.json();
      const transfersData: TransfersResponse = await transfersRes.json();

      setSummary(summaryData);
      setTransfers(transfersData);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'An error occurred while fetching data.');
    } finally {
      setLoading(false);
    }
  };

  const handleLoadMore = async () => {
    if (!transfers?.nextCursor || !address) return;
    setLoadingMore(true);
    try {
      const res = await fetch(`${API_URL}/transfers/address/${address}?limit=10&cursor=${encodeURIComponent(String(transfers.nextCursor))}`);
      if (!res.ok) {
        const errorText = await parseErrorMessage(res, 'Failed to load more transfers');
        throw new Error(errorText);
      }
      const moreData: TransfersResponse = await res.json();
      setTransfers((prev) => ({
        ...moreData,
        transfers: prev ? [...prev.transfers, ...moreData.transfers] : moreData.transfers,
      }));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'An error occurred while loading more transfers.');
    } finally {
      setLoadingMore(false);
    }
  };

  const handleSearch = (e: FormEvent) => {
    e.preventDefault();
    fetchData(address);
  };

  useEffect(() => {
    let active = true;
    const loadInitialData = async () => {
      if (active) {
        await fetchData(DEFAULT_SEEDED_ADDRESS);
      }
    };
    loadInitialData();
    return () => {
      active = false;
    };
  }, []);

  const renderDirectionBadge = (tx: Transfer) => {
    if (tx.eventType === 'mint' || tx.fromAddress === null) {
      return <span className="badge mint">↓ MINT</span>;
    }
    if (tx.eventType === 'burn' || tx.eventType === 'clawback' || tx.toAddress === null) {
      return <span className="badge burn">↑ BURN</span>;
    }
    return (
      <span className={`badge ${tx.direction}`}>
        {tx.direction === 'incoming' ? '↓ IN' : '↑ OUT'}
      </span>
    );
  };

  return (
    <div className="dashboard-container">
      <header className="glass-header">
        <h1>Wraith Portfolio</h1>
        <form onSubmit={handleSearch} className="search-form">
          <input 
            type="text" 
            value={address} 
            onChange={(e) => setAddress(e.target.value)}
            placeholder="Enter Stellar Address (G...)"
            required
            pattern="^G[A-Z0-9]{55}$"
            title="Valid Stellar public key starting with G and 56 characters long"
          />
          <button type="submit" disabled={loading}>
            {loading ? 'Searching...' : 'Search'}
          </button>
        </form>
      </header>

      {error && <div className="error-banner">{error}</div>}

      {!loading && !error && summary && (
        <main className="dashboard-content">
          <section className="holdings-section animate-in">
            <h2>Indexed Token Holdings</h2>
            <p className="section-subtitle">
              Net token flow calculated over indexed history (not an on-chain ledger balance).
            </p>
            {summary.tokens.length === 0 ? (
              <p className="empty-state">No indexed token activity found for this address.</p>
            ) : (
              <div className="cards-grid">
                {summary.tokens.map((token) => (
                  <div key={token.contractId} className="holding-card glass-card">
                    <div className="card-header">
                      <span className="token-id">{token.contractId.slice(0, 4)}...{token.contractId.slice(-4)}</span>
                    </div>
                    <div className="balance-display">
                      <span className="balance-amount">{token.displayNetFlow}</span>
                      <span className="balance-label">Indexed Net Flow</span>
                    </div>
                    <div className="stats-row">
                      <div className="stat">
                        <span className="stat-value text-green">+{token.displayTotalReceived}</span>
                        <span className="stat-label">Received</span>
                      </div>
                      <div className="stat">
                        <span className="stat-value text-red">-{token.displayTotalSent}</span>
                        <span className="stat-label">Sent</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="transfers-section animate-in delay-1">
            <h2>Recent Transfers</h2>
            {transfers?.transfers.length === 0 ? (
              <p className="empty-state">No recent transfers.</p>
            ) : (
              <div className="table-wrapper glass-card">
                <table className="transfers-table">
                  <thead>
                    <tr>
                      <th>Direction</th>
                      <th>Token</th>
                      <th>Amount</th>
                      <th>Date</th>
                    </tr>
                  </thead>
                  <tbody>
                    {transfers?.transfers.map((tx) => (
                      <tr key={tx.id} className="table-row">
                        <td>
                          {renderDirectionBadge(tx)}
                        </td>
                        <td className="mono">{tx.contractId.slice(0, 4)}...{tx.contractId.slice(-4)}</td>
                        <td className="mono font-bold">
                          {tx.direction === 'incoming' ? '+' : '-'}{tx.displayAmount}
                        </td>
                        <td className="date-cell">
                          {new Date(tx.ledgerClosedAt).toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {transfers?.hasMore && transfers?.nextCursor && (
                  <div className="load-more-container">
                    <button 
                      type="button" 
                      onClick={handleLoadMore} 
                      disabled={loadingMore}
                      className="load-more-btn"
                    >
                      {loadingMore ? 'Loading more...' : 'Load more transfers'}
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
        </main>
      )}
    </div>
  );
}

export default App;
