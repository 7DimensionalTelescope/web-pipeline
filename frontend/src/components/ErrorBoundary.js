import React from 'react';

/**
 * Catches render/lifecycle errors (and failed React.lazy chunk loads) from its
 * subtree so that a single broken tab does not blank out the whole dashboard.
 *
 * Props:
 *   - label:    human-readable name of the section, used in the fallback text.
 *   - resetKey: when this value changes the boundary clears its error state.
 *               App.js passes the active tab, so switching tabs recovers
 *               automatically instead of stranding the user on the fallback.
 *   - children: the guarded subtree.
 *
 * Styles are inline on purpose: the stylesheets are shared and this component
 * must be able to render even if a CSS/module load is what failed.
 */

const styles = {
    container: {
        margin: '24px auto',
        maxWidth: '720px',
        padding: '24px',
        border: '1px solid #f0c2c2',
        borderLeft: '4px solid #d32f2f',
        borderRadius: '6px',
        background: '#fff8f8',
        color: '#333',
        fontFamily: 'inherit',
        textAlign: 'left',
    },
    title: {
        margin: '0 0 8px',
        fontSize: '1.1rem',
        color: '#b71c1c',
    },
    message: {
        margin: '0 0 16px',
        fontSize: '0.95rem',
        lineHeight: 1.5,
        color: '#555',
    },
    actions: {
        display: 'flex',
        gap: '8px',
        flexWrap: 'wrap',
    },
    button: {
        padding: '8px 16px',
        border: 'none',
        borderRadius: '4px',
        background: '#007BFF',
        color: '#fff',
        fontSize: '0.9rem',
        cursor: 'pointer',
    },
    secondaryButton: {
        padding: '8px 16px',
        border: '1px solid #bbb',
        borderRadius: '4px',
        background: '#fff',
        color: '#555',
        fontSize: '0.9rem',
        cursor: 'pointer',
    },
    details: {
        marginTop: '16px',
        fontSize: '0.85rem',
        color: '#666',
    },
    pre: {
        marginTop: '8px',
        padding: '12px',
        maxHeight: '240px',
        overflow: 'auto',
        background: '#f2f2f2',
        borderRadius: '4px',
        fontSize: '0.78rem',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
    },
};

class ErrorBoundary extends React.Component {
    constructor(props) {
        super(props);
        this.state = { error: null, info: null };
        this.handleRetry = this.handleRetry.bind(this);
        this.handleReload = this.handleReload.bind(this);
    }

    static getDerivedStateFromError(error) {
        return { error };
    }

    componentDidCatch(error, info) {
        this.setState({ info });
        // Keep the details in the console for whoever is debugging in the field.
        console.error('[ErrorBoundary]', this.props.label || 'section', error, info);
    }

    componentDidUpdate(prevProps) {
        if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
            this.setState({ error: null, info: null });
        }
    }

    handleRetry() {
        this.setState({ error: null, info: null });
    }

    handleReload() {
        window.location.reload();
    }

    render() {
        const { error, info } = this.state;

        if (!error) {
            return this.props.children;
        }

        const label = this.props.label || 'this section';
        // A chunk that failed to download is usually a stale cached index.html
        // after a redeploy; a reload is the real fix there, not a re-render.
        const isChunkError = /Loading chunk|dynamically imported module|ChunkLoadError/i.test(
            (error && (error.message || error.name)) || ''
        );

        return (
            <div style={styles.container} role="alert">
                <h2 style={styles.title}>
                    {isChunkError ? `Could not load ${label}` : `Something went wrong in ${label}`}
                </h2>
                <p style={styles.message}>
                    {isChunkError
                        ? 'A part of the app failed to download. This usually happens when the page has been open across a new deployment. Reloading should fix it.'
                        : 'The rest of the dashboard is still working — you can retry this section, switch to another tab, or reload the page.'}
                </p>
                <div style={styles.actions}>
                    <button type="button" style={styles.button} onClick={this.handleRetry}>
                        Try again
                    </button>
                    <button type="button" style={styles.secondaryButton} onClick={this.handleReload}>
                        Reload page
                    </button>
                </div>
                <details style={styles.details}>
                    <summary style={{ cursor: 'pointer' }}>Technical details</summary>
                    <pre style={styles.pre}>
                        {String((error && error.stack) || error)}
                        {info && info.componentStack ? `\n${info.componentStack}` : ''}
                    </pre>
                </details>
            </div>
        );
    }
}

export default ErrorBoundary;
