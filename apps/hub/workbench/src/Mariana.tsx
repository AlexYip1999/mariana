// A small survey sub for first-run and empty conversations.
export function Mariana() {
    return <svg width="232" height="120" viewBox="0 0 232 120" aria-hidden="true">
        <defs>
            <linearGradient id="hull" x2=".18" y2="1">
                <stop stopColor="#80ccff"/><stop offset=".48" stopColor="#508afa"/>
                <stop offset="1" stopColor="#2148c4"/>
            </linearGradient>
            <linearGradient id="glass" x2=".75" y2="1">
                <stop stopColor="#11317e"/><stop offset="1" stopColor="#298fd7"/>
            </linearGradient>
        </defs>
        <path d="M2 87Q35 56 77 76T169 68T230 81Q212 99 167 104T63 101T2 87" fill="#e5f1ff"/>
        <path d="M11 92Q43 73 81 85T164 87T223 84Q208 105 123 110T11 92" fill="#d6e7ff"/>
        <ellipse cx="118" cy="99" rx="45" ry="5" fill="#bdd7fb"/>
        <g stroke="#a3caf8" fill="#f6fdff" strokeWidth="1.6">
            <circle cx="175" cy="40" r="5"/><circle cx="188" cy="21" r="3"/>
            <circle cx="49" cy="49" r="3"/><circle cx="38" cy="35" r="6"/>
        </g>
        <g transform="rotate(-8 115 65)">
            <path d="M107 38V25Q107 20 112 20h9" fill="none" stroke="#2e54c1" strokeWidth="6"/>
            <rect x="118" y="14" width="8" height="12" rx="3" fill="#ffad42"/>
            <rect x="92" y="31" width="34" height="22" rx="11" fill="#386ae2"/>
            <path d="M79 57 62 48Q57 46 57 53V76Q57 81 62 80L81 72" fill="#3066d9"/>
            <path d="M68 64C68 46 93 37 124 37C148 37 162 48 162 66C162 83 146 94 124 94C94 94 68 84 68 64Z" fill="url(#hull)"/>
            <path d="M83 76Q114 94 157 80Q148 94 123 94Q92 94 83 76" fill="#142c96" opacity=".34"/>
            <path d="M87 51Q96 46 110 45" stroke="#b4eaff" strokeWidth="3.5" strokeLinecap="round"/>
            <circle cx="135" cy="65" r="20" fill="#2754c5"/>
            <circle cx="135" cy="64" r="16" fill="url(#glass)" stroke="#f5fcff" strokeWidth="4"/>
            <path d="M126 61q2-6 9-6" stroke="#8cecff" fill="none" strokeWidth="3" strokeLinecap="round"/>
            <path d="m106 70-14 12q-6 6 1 6h10q7 0 11-14Z" fill="#ffb644"/>
            <circle cx="87" cy="64" r="3" fill="#c5f6ff"/><circle cx="98" cy="64" r="3" fill="#c5f6ff"/>
        </g>
        <path fill="#77aff9" d="m173 79 9-5-1 9Zm0 0q-7-8-14-1q6 8 14 1M58 90l7-4v8Zm0 0q-6-6-12 0q6 6 12 0"/>
        <path fill="#f6b137" d="m75 19 2 6 6 2-6 2-2 6-2-6-6-2 6-2Z"/>
    </svg>
}
