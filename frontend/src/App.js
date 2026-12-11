import React, { Suspense, lazy, useCallback, useState } from 'react';

import Dashboard from './components/Dashboard';
import ErrorBoundary from './components/ErrorBoundary';

import './App.css';

// Each tab is a separate async chunk. Dashboard stays eager because it renders
// at the top of the page on every view. Keeping the import factories around
// lets us warm a chunk on hover, so the Suspense fallback is usually skipped.
const importOverview = () => import('./components/Overview');
const importQueue = () => import('./components/Queue');
const importPipelineTable = () => import('./components/PipelineTable');
const importQA = () => import('./components/QA');
const importStale = () => import('./components/Stale');

const Overview = lazy(importOverview);
const Queue = lazy(importQueue);
const PipelineTable = lazy(importPipelineTable);
const QA = lazy(importQA);
const Stale = lazy(importStale);

const TAB_LOADERS = {
    overview: importOverview,
    queue: importQueue,
    pipeline: importPipelineTable,
    qa: importQA,
    stale: importStale,
};

const TAB_LABELS = {
    overview: 'the Overview tab',
    queue: 'the Queue tab',
    pipeline: 'the Pipeline tab',
    qa: 'the QA tab',
    stale: 'the Stale tab',
};

// Warm a chunk ahead of the click. Failures are ignored on purpose: if the
// download really is broken, the ErrorBoundary reports it when the tab renders.
const preloadTab = (tab) => {
    const load = TAB_LOADERS[tab];
    if (load) {
        load().catch(() => {});
    }
};

function TabFallback() {
    return (
        <div
            style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                minHeight: '240px',
                // #888 measured 3.54:1 on white, below WCAG AA.
                color: 'var(--color-text-muted, #4b5563)',
                fontSize: '0.95rem',
            }}
        >
            Loading&hellip;
        </div>
    );
}

function App() {
    const [activeTab, setActiveTab] = useState('overview'); // 'overview', 'queue', 'pipeline', 'qa', or 'stale'
    const [selectedDate, setSelectedDate] = useState(null);

    const handlePlotClick = useCallback((date) => {
        // Format date as YYYY-MM-DD
        let dateStr;
        if (date instanceof Date) {
            dateStr = date.toISOString().slice(0, 10);
        } else if (typeof date === 'string') {
            dateStr = date.slice(0, 10);
        } else {
            dateStr = new Date(date).toISOString().slice(0, 10);
        }

        // Start fetching the Pipeline chunk before the state flip so the
        // cross-tab jump usually lands without a visible loading state.
        preloadTab('pipeline');

        setSelectedDate(dateStr);
        setActiveTab('pipeline');
    }, []);

    return (
        <div className="app-container">
            <>
                <header>
                    <h1>7DT Reduction Pipeline</h1>
                </header>


                <Dashboard />

                {/* Tab Navigation */}
                <div className="tab-navigation">
                    <button
                        className={`tab-button ${activeTab === 'overview' ? 'active' : ''}`}
                        onClick={() => setActiveTab('overview')}
                        onMouseEnter={() => preloadTab('overview')}
                        onFocus={() => preloadTab('overview')}
                    >
                        Overview
                    </button>
                    <button
                        className={`tab-button ${activeTab === 'queue' ? 'active' : ''}`}
                        onClick={() => setActiveTab('queue')}
                        onMouseEnter={() => preloadTab('queue')}
                        onFocus={() => preloadTab('queue')}
                    >
                        Queue
                    </button>
                    <button
                        className={`tab-button ${activeTab === 'pipeline' ? 'active' : ''}`}
                        onClick={() => setActiveTab('pipeline')}
                        onMouseEnter={() => preloadTab('pipeline')}
                        onFocus={() => preloadTab('pipeline')}
                    >
                        Pipeline
                    </button>
                    <button
                        className={`tab-button ${activeTab === 'qa' ? 'active' : ''}`}
                        onClick={() => setActiveTab('qa')}
                        onMouseEnter={() => preloadTab('qa')}
                        onFocus={() => preloadTab('qa')}
                    >
                        QA
                    </button>
                    <button
                        className={`tab-button ${activeTab === 'stale' ? 'active' : ''}`}
                        onClick={() => setActiveTab('stale')}
                        onMouseEnter={() => preloadTab('stale')}
                        onFocus={() => preloadTab('stale')}
                    >
                        Stale
                    </button>
                </div>

                {/* Tab Content */}
                <div className="tab-content">
                    <ErrorBoundary label={TAB_LABELS[activeTab]} resetKey={activeTab}>
                        <Suspense fallback={<TabFallback />}>
                            {activeTab === 'overview' && <Overview onPlotClick={handlePlotClick} /> }
                            {activeTab === 'queue' && <Queue />}
                            {activeTab === 'pipeline' && <PipelineTable initialDate={selectedDate} />}
                            {activeTab === 'qa' && <QA />}
                            {activeTab === 'stale' && <Stale />}
                        </Suspense>
                    </ErrorBoundary>
                </div>

                <div className="footer-spacer"></div>

                <footer className="footer">
                    <div className="footer-content">
                        <p>
                            This pipeline operates using the updated 7DT Pipeline (aka py7dt v1.0 {' '}
                            <a href="https://github.com/7DimensionalTelescope/pipeline" target="_blank" rel="noopener noreferrer">GitHub</a>)
                            and is supported by Web Application v1.0 (see{' '}
                            <a href="https://github.com/7DimensionalTelescope/web-pipeline" target="_blank" rel="noopener noreferrer">GitHub</a>).
                        </p>
                        <p>If you have any questions, please contact:
                            <a href="mailto:myungshin.im@gmail.com?cc=donggeun.tak@gmail.com"> Prof. Myungshin Im</a>
                        </p>
                    </div>
                </footer>
            </>
        </div>
    );
}

export default App;
