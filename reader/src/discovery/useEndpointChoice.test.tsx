import { act, render, screen } from '@testing-library/react';
import { EndpointMonitor } from './monitor';
import { useEndpointChoice } from './useEndpointChoice';
import { makeWorld } from './testkit.test-util';

function View({ m }: { m: EndpointMonitor }) {
  const s = useEndpointChoice(m);
  return <p data-testid="s">{s.choice ? `${s.choice.endpointId}:${s.choice.kind}` : s.noEndpoint ? 'none' : 'probing'}</p>;
}

describe('useEndpointChoice', () => {
  it('shows the monitor\'s choice as it changes', async () => {
    const w = await makeWorld();
    const reach = { cloud: true };
    const m = new EndpointMonitor({
      endpoints: () => w.endpoints,
      catalogueState: () => 'valid',
      heldVersion: () => 1,
      probe: async (e) => (e.id === 'ep-cloud' && reach.cloud ? { kind: 'ok', answer: { catalogue_version: 1 } as never, rttMs: 10 } : { kind: 'fail' }),
      refresh: async () => {},
      now: () => 1,
      hasSession: () => false,
      sendInFlight: () => false,
    });
    render(<View m={m} />);
    expect(screen.getByTestId('s')).toHaveTextContent('none');
    await act(async () => {
      await m.round();
    });
    expect(screen.getByTestId('s')).toHaveTextContent('ep-cloud:initial');
  });
});
