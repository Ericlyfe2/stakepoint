import PageBack from '../components/PageBack.jsx';

// Virtual betting is switched off: there is no server-side game behind it, so
// no ticket could be drawn, recorded or paid honestly.
export default function VirtualsPage() {
  return (
    <main className="page-wrap">
      <PageBack />
      <div className="page-head">
        <p className="eyebrow">VIRTUALS</p>
        <h1>Virtual games are unavailable.</h1>
        <p className="lede">No virtual bets are being accepted.</p>
      </div>
    </main>
  );
}
