import React, { useEffect, useId, useRef, useState } from 'react';
import { TextField, Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material';
import axios from 'axios';
import '../App.css';
import { baseurl } from '../config';

const LoginForm = ({ open, notice, onLoggedIn, onCancel }) => {
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    const [submitting, setSubmitting] = useState(false);

    // Stable, unique ids: the dialog names itself from its own title and
    // description, and MUI derives the helper-text id from the input id so the
    // error message is announced as part of the field rather than floating
    // unattached.
    const baseId = useId();
    const titleId = `${baseId}-title`;
    const descriptionId = `${baseId}-description`;
    const usernameId = `${baseId}-username`;
    const inputId = `${baseId}-password`;

    const inputRef = useRef(null);

    useEffect(() => {
        if (open) {
            setUsername('');
            setPassword('');
            setError('');
            setSubmitting(false);
        }
    }, [open]);

    // The submit button stays enabled while the request is in flight - a
    // disabled button drops keyboard focus to the document body - so the guard
    // lives here instead.
    const handleSubmit = async (e) => {
        e.preventDefault();
        if (submitting) {
            return;
        }
        setSubmitting(true);
        try {
            // withCredentials so the server's signed session cookie is stored
            // and replayed: the server checks it on every restricted request.
            const response = await axios.post(
                `${baseurl}/validate-password`,
                { username, password },
                { withCredentials: true }
            );

            if (response.data.success) {
                onLoggedIn();
            } else {
                setError('Wrong user name or password.');
            }
        } catch (err) {
            const status = err.response?.status;
            if (status === 429) {
                // Throttled: the server tells us how long to wait.
                const retryAfter = Number(err.response?.headers?.['retry-after']);
                const wait = Number.isFinite(retryAfter) && retryAfter > 0
                    ? ` Try again in ${Math.ceil(retryAfter / 60)} minute(s).`
                    : '';
                setError((err.response?.data?.error || 'Too many attempts.') + wait);
            } else if (status === 401) {
                setError(err.response?.data?.error || 'Wrong user name or password.');
            } else if (status === 503 && err.response?.data?.error) {
                // No accounts on the server yet; the sentence names the tool.
                setError(err.response.data.error);
            } else {
                setError('An error occurred while logging in.');
            }
        } finally {
            setSubmitting(false);
        }
    };

    // A rejected password leaves focus on the button, where the error message
    // is neither reachable nor obviously related. Put the caret back in the
    // field with the wrong value selected, so retyping just works.
    useEffect(() => {
        if (error && inputRef.current) {
            inputRef.current.focus();
            inputRef.current.select();
        }
    }, [error]);

    const handleChange = (setValue) => (e) => {
        setValue(e.target.value);
        // Drop a stale error as soon as the value changes, so the alert never
        // describes something the user has already corrected.
        if (error) {
            setError('');
        }
    };

    // Fires for both the Escape key and a backdrop click; the parent decides
    // what closing means, exactly as before.
    const handleClose = () => {
        if (onCancel) {
            onCancel();
        }
    };

    return (
        <Dialog
            open={open}
            onClose={handleClose}
            aria-labelledby={titleId}
            aria-describedby={descriptionId}
        >
            <DialogTitle id={titleId}>
                <Typography variant="h6" component="div" className="password-form-title">
                    Log in
                </Typography>
            </DialogTitle>
            <form onSubmit={handleSubmit} noValidate>
                <DialogContent>
                    <Typography id={descriptionId} variant="body1" component="p" gutterBottom>
                        {notice || 'Enter your user name and password.'}
                    </Typography>
                    <TextField
                        autoFocus
                        id={usernameId}
                        name="username"
                        margin="dense"
                        label="User name"
                        fullWidth
                        required
                        value={username}
                        onChange={handleChange(setUsername)}
                        autoComplete="username"
                        slotProps={{
                            htmlInput: {
                                autoCapitalize: 'off',
                                autoCorrect: 'off',
                                spellCheck: 'false',
                            },
                        }}
                    />
                    <TextField
                        id={inputId}
                        name="password"
                        inputRef={inputRef}
                        margin="dense"
                        label="Password"
                        type="password"
                        fullWidth
                        required
                        value={password}
                        onChange={handleChange(setPassword)}
                        error={!!error}
                        helperText={error || ' '}
                        autoComplete="current-password"
                        slotProps={{
                            htmlInput: {
                                autoCapitalize: 'off',
                                autoCorrect: 'off',
                                spellCheck: 'false',
                            },
                            // A permanently present live region (the helper
                            // text always renders, blank when there is no
                            // error) is the reliable way to have the failure
                            // read out. MUI already wires aria-describedby to
                            // it and sets aria-invalid from the error prop.
                            formHelperText: {
                                role: 'alert',
                            },
                        }}
                    />
                </DialogContent>
                <DialogActions>
                    {onCancel && (
                        <Button type="button" onClick={onCancel} color="inherit">
                            Cancel
                        </Button>
                    )}
                    <Button
                        type="submit"
                        color="primary"
                        variant="contained"
                        aria-disabled={submitting}
                        aria-busy={submitting}
                    >
                        Log in
                    </Button>
                </DialogActions>
            </form>
        </Dialog>
    );
};

export default LoginForm;
