import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { IntelligenceCard } from './IntelligenceCard';
import type { Alert } from '@/lib/alerts';

const movedAlert: Alert = {
  id: 'al_1', brand_id: 'b1', brand_name: 'Acme', brand_domain: 'acme.com',
  alert_type: 'operation_movement', severity: 'medium',
  title: 'Infrastructure behind threats to Acme has moved',
  summary: 'Infrastructure moved.',
  details: JSON.stringify({
    cluster_id: 'cluster_ip_1.2.3.4', new_ip_count: 3, new_asn_count: 2,
    new_asns: 'AS12345, AS6789', prev_asns: 'AS111', your_active_threats: 5,
    movement_detected_at: '2026-12-01T10:00:00Z',
  }),
  source_type: 'infrastructure_cluster', source_id: 'cluster_ip_1.2.3.4',
  ai_assessment: null, ai_recommendations: null, status: 'new',
  acknowledged_at: null, resolved_at: null, resolution_notes: null,
  assigned_to: null, assigned_to_name: null, created_at: '2026-12-01T10:00:00Z',
};

vi.mock('@/lib/alerts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/alerts')>();
  return {
    ...actual,
    useAlert: vi.fn(() => ({ data: movedAlert, isLoading: false, error: null })),
    useCanTriage: vi.fn(() => false),
    useIsStaff: vi.fn(() => false),
  };
});
vi.mock('@/lib/threats', () => ({ useThreatDetail: vi.fn(() => ({ data: undefined })) }));
vi.mock('./AlertActions', () => ({
  AlertActions: () => null, AssigneeControl: () => null, StaffTriageNote: () => null,
}));
vi.mock('./AiAssessment', () => ({ AiAssessmentPanel: () => null }));
vi.mock('@/features/investigations/AddToInvestigation', () => ({ AddToInvestigation: () => null }));

describe('IntelligenceCard — operation_movement evidence', () => {
  it('shows friendly labels and hides the internal cluster id', async () => {
    const { default: userEvent } = await import('@testing-library/user-event');
    render(
      <MemoryRouter initialEntries={['/alerts/al_1']}>
        <Routes><Route path="/alerts/:alertId" element={<IntelligenceCard />} /></Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText('operation movement')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Evidence/ }));
    expect(screen.getByText('New networks (ASN)')).toBeInTheDocument();
    expect(screen.getByText('AS12345, AS6789')).toBeInTheDocument();
    expect(screen.getByText('Previous networks')).toBeInTheDocument();
    expect(screen.getByText('New IP addresses')).toBeInTheDocument();
    expect(screen.getByText('Your active threats in this operation')).toBeInTheDocument();
    expect(screen.getByText('Detected')).toBeInTheDocument();
    expect(screen.queryByText(/cluster/i, { selector: 'dt, dd' })).toBeNull();
    expect(screen.queryByText(/1\.2\.3\.4/)).toBeNull();
    expect(screen.queryByText(/2026-12-01T10/)).toBeNull();
  });
});
