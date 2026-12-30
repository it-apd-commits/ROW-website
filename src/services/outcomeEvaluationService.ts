import { supabase } from '@/lib/supabase';
import { getScale } from '@/config/outcomeScales';
import type { ScaleConfig } from '@/config/outcomeScales';
import { DISABILITY_TYPES } from '@/constants/beneficiaryDropdowns';
import { normalizeDonor, UNSPECIFIED_DONOR } from '@/services/dashboardService';
import type { OutcomeRow, OutcomeSummary, OutcomeFilters, OutcomeStatus } from '@/types/outcomeEvaluation';

// FIM scales are configured with condition: 'Disability', but clinical_assessment
// rows may have been saved with a specific disability sub-type as their condition
// (see isDisabilityCondition) — match all of them, not just the literal 'Disability'.
const DISABILITY_CONDITION_VALUES = ['Disability', ...DISABILITY_TYPES];

interface BaselineRecord {
    patient_id: string;
    condition: string | null;
    disability_type: string | null;
    created_at?: string;
    [key: string]: unknown;
}

interface FollowUpRecord {
    patient_id: string;
    visit_date: string;
    condition: string | null;
    [key: string]: unknown;
}

interface InitialRecord {
    patient_id: string;
    patient_name: string;
    primary_condition: string | null;
    phone?: string | null;
}

// Supabase caps selects at 1000 rows by default; page through .range()
// so results aren't silently truncated on large tables.
const fetchAllRows = async <T>(
    buildQuery: () => { range: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }> }
): Promise<T[]> => {
    const PAGE_SIZE = 1000;
    const rows: T[] = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
        const { data, error } = await buildQuery().range(offset, offset + PAGE_SIZE - 1);
        if (error) throw error;
        const page = data ?? [];
        rows.push(...page);
        if (page.length < PAGE_SIZE) break;
    }
    return rows;
};

// Batch ids for .in() filters so request URLs stay bounded.
const ID_CHUNK_SIZE = 200;
const chunk = <T>(arr: T[], size: number): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < arr.length; i += size) {
        out.push(arr.slice(i, i + size));
    }
    return out;
};

// initial_assessment has no donor column of its own — soft-link to the
// beneficiaries table via normalized name/phone, same approach used by
// AssessmentHistory.tsx and Dashboard.tsx (beneficiary_id isn't reliably
// backfilled for older or offline-created records).
const normalizeName = (n: string | null | undefined): string => (n || '').trim().toLowerCase();
const normalizePhone = (p: string | null | undefined): string => (p || '').trim();

async function buildDonorResolver(): Promise<(name?: string | null, phone?: string | null) => string> {
    const rows = await fetchAllRows<{ name: string | null; mobile_no: string | null; donor: string | null }>(() =>
        supabase.from('beneficiaries').select('name, mobile_no, donor')
    );
    const donorByName = new Map<string, string>();
    const donorByPhone = new Map<string, string>();
    rows.forEach((b) => {
        const d = normalizeDonor(b.donor);
        const n = normalizeName(b.name);
        const p = normalizePhone(b.mobile_no);
        if (n) donorByName.set(n, d);
        if (p) donorByPhone.set(p, d);
    });
    return (name?: string | null, phone?: string | null): string => {
        const n = normalizeName(name);
        const p = normalizePhone(phone);
        if (n && donorByName.has(n)) return donorByName.get(n)!;
        if (p && donorByPhone.has(p)) return donorByPhone.get(p)!;
        return UNSPECIFIED_DONOR;
    };
}

// Distinct donor list for the Reports filter + Export Filters popup dropdowns.
export async function getDonorOptions(): Promise<string[]> {
    const rows = await fetchAllRows<{ donor: string | null }>(() =>
        supabase.from('beneficiaries').select('donor')
    );
    const donors = new Set<string>();
    rows.forEach((r) => donors.add(normalizeDonor(r.donor)));
    return Array.from(donors).sort((a, b) => a.localeCompare(b));
}

export function classifyNumeric(
    baseline: number | null,
    current: number | null,
    direction: 'higher_better' | 'lower_better'
): OutcomeStatus {
    if (baseline === null || current === null) return 'not_evaluable';
    if (baseline === current) return 'same';
    const delta = current - baseline;
    if (direction === 'higher_better') return delta > 0 ? 'improved' : 'declined';
    return delta < 0 ? 'improved' : 'declined';
}

export function classifyCategorical(
    baseline: string | null,
    current: string | null,
    ordinal: string[],
    direction: 'higher_better' | 'lower_better'
): OutcomeStatus {
    if (!baseline || !current) return 'not_evaluable';
    const bIdx = ordinal.indexOf(baseline);
    const cIdx = ordinal.indexOf(current);
    if (bIdx === -1 || cIdx === -1) return 'not_evaluable';
    if (bIdx === cIdx) return 'same';
    if (direction === 'higher_better') return cIdx > bIdx ? 'improved' : 'declined';
    return cIdx < bIdx ? 'improved' : 'declined';
}

export function classifyClinicianEntered(
    value: string | null,
    bucketMap: Record<string, string>
): OutcomeStatus {
    if (!value) return 'not_evaluable';
    const mapped = bucketMap[value];
    if (!mapped) return 'not_evaluable';
    return mapped as OutcomeStatus;
}

export function toNumeric(val: unknown): number | null {
    if (val === null || val === undefined || val === '') return null;
    if (typeof val === 'number') return val;
    if (typeof val === 'string') {
        const match = val.match(/^(\d+)/);
        if (match) return parseInt(match[1], 10);
    }
    return null;
}

export function classifyByScale(
    scale: ScaleConfig,
    baselineValue: unknown,
    currentValue: unknown
): OutcomeStatus {
    if (scale.family === 'clinician_entered' && scale.bucketMap) {
        return classifyClinicianEntered(currentValue as string | null, scale.bucketMap);
    }
    if (scale.family === 'numeric') {
        return classifyNumeric(toNumeric(baselineValue), toNumeric(currentValue), scale.direction);
    }
    if (scale.family === 'categorical' && scale.ordinal) {
        return classifyCategorical(
            baselineValue as string | null,
            currentValue as string | null,
            scale.ordinal,
            scale.direction
        );
    }
    return 'not_evaluable';
}

export function summarize(rows: OutcomeRow[]): OutcomeSummary {
    const summary: OutcomeSummary = {
        total: rows.length,
        improved: 0,
        declined: 0,
        same: 0,
        baseline_only: 0,
        needs_referral: 0,
        not_evaluable: 0,
    };
    for (const r of rows) {
        if (r.status in summary) {
            summary[r.status as keyof OutcomeSummary]++;
        }
    }
    return summary;
}

// All-time count of beneficiaries with a baseline under this scale's condition
// (and disability sub-type, if given) — deliberately ignores fromDate/toDate,
// unlike getOutcomes(), so the Reports page can show it alongside the
// date-filtered "Total Patients" count for context (e.g. "184 of 913 total").
export async function getConditionTotalCount(scaleId: string, disabilityType?: string, donor?: string): Promise<number> {
    const scale = getScale(scaleId);
    if (!scale) return 0;

    const rows = await fetchAllRows<{ patient_id: string }>(() => {
        let query = supabase.from('clinical_assessment').select('patient_id');
        if (scale.condition === 'Disability') {
            query = query.in('condition', DISABILITY_CONDITION_VALUES);
        } else if (scale.condition) {
            query = query.eq('condition', scale.condition);
        }
        if (disabilityType) {
            query = query.ilike('disability_type', disabilityType);
        }
        return query;
    });

    const ids = new Set(rows.map(r => r.patient_id));

    if (donor && donor !== 'all') {
        const idBatches = chunk(Array.from(ids), ID_CHUNK_SIZE);
        const initials: { patient_id: string; patient_name: string; phone: string | null }[] = [];
        for (const idBatch of idBatches) {
            const batch = await fetchAllRows<{ patient_id: string; patient_name: string; phone: string | null }>(() =>
                supabase.from('initial_assessment').select('patient_id, patient_name, phone').in('patient_id', idBatch)
            );
            initials.push(...batch);
        }
        const resolveDonor = await buildDonorResolver();
        const donorIds = new Set(
            initials.filter(i => resolveDonor(i.patient_name, i.phone) === donor).map(i => i.patient_id)
        );
        return donorIds.size;
    }

    return ids.size;
}

export async function getOutcomes(filters: OutcomeFilters): Promise<OutcomeRow[]> {
    const scale = getScale(filters.scaleId);
    if (!scale) throw new Error(`Unknown scale: ${filters.scaleId}`);

    const initials = await fetchAllRows<InitialRecord>(() => supabase
        .from('initial_assessment')
        .select('patient_id, patient_name, primary_condition, phone'));
    if (initials.length === 0) return [];

    let scopedInitials = initials;
    if (filters.donor && filters.donor !== 'all') {
        const resolveDonor = await buildDonorResolver();
        scopedInitials = initials.filter(i => resolveDonor(i.patient_name, i.phone) === filters.donor);
        if (scopedInitials.length === 0) return [];
    }

    const initialMap = new Map<string, InitialRecord>();
    for (const i of scopedInitials as InitialRecord[]) {
        initialMap.set(i.patient_id, i);
    }

    const patientIds = scopedInitials.map((i: InitialRecord) => i.patient_id);

    const clinicals: BaselineRecord[] = [];
    const followUps: FollowUpRecord[] = [];

    for (const idBatch of chunk(patientIds, ID_CHUNK_SIZE)) {
        const [batchClinicals, batchFollowUps] = await Promise.all([
            fetchAllRows<BaselineRecord>(() => {
                let clinicalQuery = supabase
                    .from('clinical_assessment')
                    .select('*')
                    .in('patient_id', idBatch)
                    .order('created_at', { ascending: true });

                if (scale.condition === 'Disability') {
                    clinicalQuery = clinicalQuery.in('condition', DISABILITY_CONDITION_VALUES);
                } else if (scale.condition) {
                    clinicalQuery = clinicalQuery.eq('condition', scale.condition);
                }

                if (filters.disabilityType) {
                    clinicalQuery = clinicalQuery.ilike('disability_type', filters.disabilityType);
                }

                return clinicalQuery;
            }),
            fetchAllRows<FollowUpRecord>(() => {
                let followUpQuery = supabase
                    .from('follow_up_assessment')
                    .select('*')
                    .in('patient_id', idBatch)
                    .order('visit_date', { ascending: false });

                if (filters.fromDate) {
                    followUpQuery = followUpQuery.gte('visit_date', filters.fromDate);
                }
                if (filters.toDate) {
                    followUpQuery = followUpQuery.lte('visit_date', filters.toDate);
                }

                return followUpQuery;
            }),
        ]);
        clinicals.push(...batchClinicals);
        followUps.push(...batchFollowUps);
    }

    if (clinicals.length === 0) return [];

    const baselineMap = new Map<string, BaselineRecord>();
    for (const c of clinicals as BaselineRecord[]) {
        if (!baselineMap.has(c.patient_id)) {
            baselineMap.set(c.patient_id, c);
        }
    }

    const latestFollowUpMap = new Map<string, FollowUpRecord>();
    const followUpCountMap = new Map<string, number>();
    for (const f of followUps as FollowUpRecord[]) {
        if (!latestFollowUpMap.has(f.patient_id)) {
            latestFollowUpMap.set(f.patient_id, f);
        }
        followUpCountMap.set(f.patient_id, (followUpCountMap.get(f.patient_id) || 0) + 1);
    }

    const rows: OutcomeRow[] = [];
    // A From/To Date filter is scoped to follow-up visits (the field labels say
    // so) — a patient with no follow-up landing inside that window has nothing
    // to show for the selected period, so exclude them entirely instead of
    // falling back to a dateless "Baseline Only" row. Without this, the date
    // filter never changed the row count and looked like it did nothing.
    const hasDateFilter = Boolean(filters.fromDate || filters.toDate);

    for (const [patientId, baseline] of baselineMap) {
        const initial = initialMap.get(patientId);
        if (!initial) continue;

        const followUp = latestFollowUpMap.get(patientId);

        const baselineValue = baseline[scale.baselineField] ?? null;

        if (!followUp) {
            if (hasDateFilter) continue;
            rows.push({
                patient_id: patientId,
                file_number: patientId,
                name: initial.patient_name,
                scale_id: scale.id,
                baseline_value: baselineValue as string | number | null,
                baseline_date: baseline.created_at || null,
                current_value: null,
                current_date: null,
                status: 'baseline_only',
                follow_up_count: followUpCountMap.get(patientId) || 0,
            });
            continue;
        }

        const currentValue = followUp[scale.followUpField] ?? null;

        const status = classifyByScale(scale, baselineValue, currentValue);

        rows.push({
            patient_id: patientId,
            file_number: patientId,
            name: initial.patient_name,
            scale_id: scale.id,
            baseline_value: baselineValue as string | number | null,
            baseline_date: baseline.created_at || null,
            current_value: currentValue as string | number | null,
            current_date: followUp.visit_date,
            status,
            follow_up_count: followUpCountMap.get(patientId) || 0,
        });
    }

    return rows;
}

// Fallback for conditions with no configured outcome scale (e.g. Hearing
// Impairment) — lists beneficiaries under that condition with whatever
// baseline/follow-up dates exist, but with no baseline/current VALUE and
// status always 'not_evaluable', since there's no scale to score them against.
export async function getBeneficiariesByCondition(
    condition: string,
    filters: { fromDate?: string; toDate?: string; donor?: string } = {}
): Promise<OutcomeRow[]> {
    const initials = await fetchAllRows<InitialRecord>(() => supabase
        .from('initial_assessment')
        .select('patient_id, patient_name, primary_condition, phone')
        .eq('primary_condition', condition));
    if (initials.length === 0) return [];

    let scopedInitials = initials;
    if (filters.donor && filters.donor !== 'all') {
        const resolveDonor = await buildDonorResolver();
        scopedInitials = initials.filter(i => resolveDonor(i.patient_name, i.phone) === filters.donor);
        if (scopedInitials.length === 0) return [];
    }

    const initialMap = new Map<string, InitialRecord>();
    for (const i of scopedInitials) initialMap.set(i.patient_id, i);
    const patientIds = scopedInitials.map(i => i.patient_id);

    const clinicals: { patient_id: string; created_at?: string }[] = [];
    const followUps: { patient_id: string; visit_date: string }[] = [];

    for (const idBatch of chunk(patientIds, ID_CHUNK_SIZE)) {
        const [batchClinicals, batchFollowUps] = await Promise.all([
            fetchAllRows<{ patient_id: string; created_at?: string }>(() =>
                supabase.from('clinical_assessment').select('patient_id, created_at')
                    .in('patient_id', idBatch).order('created_at', { ascending: true })),
            fetchAllRows<{ patient_id: string; visit_date: string }>(() => {
                let q = supabase.from('follow_up_assessment').select('patient_id, visit_date')
                    .in('patient_id', idBatch).order('visit_date', { ascending: false });
                if (filters.fromDate) q = q.gte('visit_date', filters.fromDate);
                if (filters.toDate) q = q.lte('visit_date', filters.toDate);
                return q;
            }),
        ]);
        clinicals.push(...batchClinicals);
        followUps.push(...batchFollowUps);
    }

    const baselineDateMap = new Map<string, string | undefined>();
    for (const c of clinicals) {
        if (!baselineDateMap.has(c.patient_id)) baselineDateMap.set(c.patient_id, c.created_at);
    }

    const latestFollowUpMap = new Map<string, string>();
    const followUpCountMap = new Map<string, number>();
    for (const f of followUps) {
        if (!latestFollowUpMap.has(f.patient_id)) latestFollowUpMap.set(f.patient_id, f.visit_date);
        followUpCountMap.set(f.patient_id, (followUpCountMap.get(f.patient_id) || 0) + 1);
    }

    // Same semantic as getOutcomes: the date range is scoped to follow-up
    // visits, so a patient with no follow-up landing in that window has
    // nothing to show for the selected period.
    const hasDateFilter = Boolean(filters.fromDate || filters.toDate);

    const rows: OutcomeRow[] = [];
    for (const [patientId, initial] of initialMap) {
        const currentDate = latestFollowUpMap.get(patientId) || null;
        if (hasDateFilter && !currentDate) continue;
        rows.push({
            patient_id: patientId,
            file_number: patientId,
            name: initial.patient_name,
            scale_id: '',
            baseline_value: null,
            baseline_date: baselineDateMap.get(patientId) || null,
            current_value: null,
            current_date: currentDate,
            status: 'not_evaluable',
            follow_up_count: followUpCountMap.get(patientId) || 0,
        });
    }

    return rows;
}

export interface HearingImpairmentBreakdown {
    byType: { name: string; value: number }[];
    bySeverity: { name: string; value: number }[];
    total: number;
}

// Reports/Analytics only — breaks down beneficiaries under the 'Hearing
// Impairment' condition by hearing_loss_type and hearing_loss_severity
// (captured on Initial Assessment only when Service Referral / Assessment
// Needed = 'Hearing Assessment / Hearing Aid Camp', so not every Hearing
// Impairment beneficiary necessarily has these filled in).
export async function getHearingImpairmentBreakdown(donor?: string): Promise<HearingImpairmentBreakdown> {
    const initials = await fetchAllRows<{
        patient_id: string;
        patient_name: string;
        phone: string | null;
        hearing_loss_type: string | null;
        hearing_loss_severity: string | null;
    }>(() => supabase
        .from('initial_assessment')
        .select('patient_id, patient_name, phone, hearing_loss_type, hearing_loss_severity')
        .eq('primary_condition', 'Hearing Impairment'));

    let scoped = initials;
    if (donor && donor !== 'all') {
        const resolveDonor = await buildDonorResolver();
        scoped = initials.filter(i => resolveDonor(i.patient_name, i.phone) === donor);
    }

    const countBy = (key: 'hearing_loss_type' | 'hearing_loss_severity') => {
        const counts = new Map<string, number>();
        for (const i of scoped) {
            const v = i[key];
            if (!v) continue;
            counts.set(v, (counts.get(v) || 0) + 1);
        }
        return Array.from(counts.entries()).map(([name, value]) => ({ name, value }));
    };

    return {
        byType: countBy('hearing_loss_type'),
        bySeverity: countBy('hearing_loss_severity'),
        total: scoped.length,
    };
}
