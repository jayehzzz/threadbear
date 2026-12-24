// Pull request pills in a reply, on sample PRs with no backend
// (web/prs-fixture.html), drawn by the real transcript, for checking them
// beside the Mac's. ?dark=1 for the dark look, ?shared=1 for a shared page,
// whose readers have no Mac to ask. Dev only.
import { StrictMode, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { TranscriptRows } from './transcript-rows';
import type { PageMessage } from './messages';
import { createPrFacts, type PrFact } from './pr-facts';
import { PrFactsContext } from './pr-pill';
import './styles.css';

const params = new URLSearchParams(location.search);
if (params.get('dark') === '1') document.documentElement.dataset.theme = 'dark';

const pull = 'https://github.com/acme/app/pull';
const SAMPLE: PrFact[] = [
  { url: `${pull}/72`, state: 'open', title: 'Fewer approvals when a fork brings in a release' },
  { url: `${pull}/73`, state: 'draft', title: 'Tidy the imports' },
  { url: `${pull}/74`, state: 'merged', title: 'Faster search' },
  { url: `${pull}/75`, state: 'closed', title: 'Bring back the old sidebar' },
];

const messages: PageMessage[] = [
  { seq: 1, role: 'user', at: new Date().toISOString(), text: `How is [#72](${pull}/72) going?` },
  {
    seq: 2,
    role: 'assistant',
    at: new Date().toISOString(),
    text: `**It clashes with your open PR [#72](${pull}/72)**, which starts retiring \`ai-files\`. Whichever lands second needs a rebase.\n\n- [#74](${pull}/74) covers #6, and [PR 73](${pull}/73) is still a draft. The old one, [app#75](${pull}/75), was closed.\n- The timer half was [fixed in this one](${pull}/74), and [Timer confirmation #74](${pull}/74) has its own name.\n- ${pull}/76 isn't one GitHub gave.\n\n| PR | Where it is |\n|---|---|\n| [#72](${pull}/72) | Open |`,
  },
];

function Page() {
  const facts = useMemo(() => createPrFacts(async (urls) => SAMPLE.filter((f) => urls.includes(f.url))), []);
  return (
    <PrFactsContext.Provider value={params.get('shared') === '1' ? undefined : facts}>
      <div className="messages" style={{ height: '100vh' }}>
        <TranscriptRows items={messages.map((m) => ({ kind: 'message', m }))} messages={messages} pictures={[]} busy={false} threadPath={(id) => `/t/${id}`} />
      </div>
    </PrFactsContext.Provider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);
