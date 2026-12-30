import { useState, useEffect } from 'react';
import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer } from 'recharts';
import { Card } from '@/components/common/Card';
import { Ear } from 'lucide-react';
import { getHearingImpairmentBreakdown } from '@/services/outcomeEvaluationService';

interface Props {
    donor?: string;
}

interface SliceRow {
    name: string;
    value: number;
}

// Hearing Loss Type is unordered identity data — validated categorical slots
// 1-3 (blue/orange/aqua), which clear all-pairs CVD safety at 3 series.
const TYPE_COLORS: Record<string, string> = {
    Conductive: '#2a78d6',
    Sensorineural: '#eb6834',
    Mixed: '#1baf7a',
};

// Severity is an ordered scale (Mild -> Profound), so it uses a single-hue
// ordinal ramp (light -> dark) instead of unrelated categorical colors.
const SEVERITY_ORDER = ['Mild', 'Moderate', 'Moderately Severe', 'Severe', 'Profound'];
const SEVERITY_COLORS: Record<string, string> = {
    Mild: '#86b6ef',
    Moderate: '#5598e7',
    'Moderately Severe': '#2a78d6',
    Severe: '#1c5cab',
    Profound: '#104281',
};

function sortRows(rows: SliceRow[], order: string[]): SliceRow[] {
    return [...rows].sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
}

function MiniPie({ title, rows, colors, emptyLabel }: { title: string; rows: SliceRow[]; colors: Record<string, string>; emptyLabel: string }) {
    const total = rows.reduce((s, r) => s + r.value, 0);
    const percentOf = (v: number) => (total > 0 ? Math.round((v / total) * 100) : 0);

    return (
        <Card className="p-6 flex flex-col space-y-4">
            <h4 className="text-sm font-bold text-gray-700 uppercase tracking-wider">{title}</h4>
            {total === 0 ? (
                <div className="flex flex-col items-center justify-center h-[180px] text-gray-400">
                    <Ear size={40} className="mb-2 opacity-20" />
                    <p className="text-sm">{emptyLabel}</p>
                </div>
            ) : (
                <>
                    <div className="relative h-[180px]">
                        <ResponsiveContainer width="100%" height="100%">
                            <PieChart>
                                <Pie
                                    data={rows}
                                    dataKey="value"
                                    nameKey="name"
                                    innerRadius={55}
                                    outerRadius={78}
                                    paddingAngle={2}
                                    startAngle={90}
                                    endAngle={-270}
                                >
                                    {rows.map(r => (
                                        <Cell key={r.name} fill={colors[r.name] || '#9ca3af'} stroke="#FFFFFF" strokeWidth={2} />
                                    ))}
                                </Pie>
                                <Tooltip
                                    formatter={(value: number | undefined, name: string | undefined) => {
                                        const v = value ?? 0;
                                        return [`${v.toLocaleString()} (${percentOf(v)}%)`, name ?? ''];
                                    }}
                                    contentStyle={{ borderRadius: '8px', border: 'none', boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)' }}
                                />
                            </PieChart>
                        </ResponsiveContainer>
                        <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
                            <span className="text-xl font-bold text-text-main">{total.toLocaleString()}</span>
                            <span className="text-[10px] font-medium text-gray-400 uppercase tracking-wide">Recorded</span>
                        </div>
                    </div>

                    {/* Legend doubles as the visible-label relief for the lower-contrast slice */}
                    <div className="space-y-1.5">
                        {rows.map(r => (
                            <div key={r.name} className="flex items-center justify-between text-xs">
                                <div className="flex items-center gap-2">
                                    <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: colors[r.name] || '#9ca3af' }}></span>
                                    <span className="font-medium text-text-main">{r.name}</span>
                                </div>
                                <div className="flex items-center gap-2">
                                    <span className="text-text-muted">{r.value.toLocaleString()}</span>
                                    <span className="text-[10px] font-bold text-gray-500 bg-gray-100 px-2 py-0.5 rounded-full min-w-[2.75rem] text-center">
                                        {percentOf(r.value)}%
                                    </span>
                                </div>
                            </div>
                        ))}
                    </div>
                </>
            )}
        </Card>
    );
}

export function HearingImpairmentCharts({ donor }: Props) {
    const [loading, setLoading] = useState(true);
    const [byType, setByType] = useState<SliceRow[]>([]);
    const [bySeverity, setBySeverity] = useState<SliceRow[]>([]);
    const [totalRecorded, setTotalRecorded] = useState(0);

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        getHearingImpairmentBreakdown(donor).then(data => {
            if (cancelled) return;
            setByType(data.byType);
            setBySeverity(sortRows(data.bySeverity, SEVERITY_ORDER));
            setTotalRecorded(data.total);
            setLoading(false);
        });
        return () => { cancelled = true; };
    }, [donor]);

    if (loading) {
        return (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {[0, 1].map(i => (
                    <Card key={i} className="p-6 h-[320px] flex items-center justify-center">
                        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
                    </Card>
                ))}
            </div>
        );
    }

    return (
        <div className="space-y-2">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <MiniPie
                    title="Hearing Loss Type"
                    rows={byType}
                    colors={TYPE_COLORS}
                    emptyLabel="No hearing loss type recorded yet"
                />
                <MiniPie
                    title="Severity"
                    rows={bySeverity}
                    colors={SEVERITY_COLORS}
                    emptyLabel="No severity recorded yet"
                />
            </div>
            {totalRecorded === 0 && (
                <p className="text-xs text-gray-400 text-center">
                    These fields are only captured when "Service Referral / Assessment Needed" is set to
                    "Hearing Assessment / Hearing Aid Camp" on the Initial Assessment — not every Hearing
                    Impairment beneficiary below necessarily has them filled in.
                </p>
            )}
        </div>
    );
}
