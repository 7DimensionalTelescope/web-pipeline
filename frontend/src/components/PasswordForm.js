import React, { useEffect, useId, useRef, useState } from 'react';
import { TextField, Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material';
import axios from 'axios';
import '../App.css';
import { baseurl } from '../config';

const PasswordForm = ({
    open,
    onPasswordSubmit,
    onCancel,
    title = 'Secure Access',
    description = 'Please enter the password to continue.'
}) => {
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
    const inputId = `${baseId}-password`;

    const inputRef = useRef(null);

    useEffect(() => {
        if (open) {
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
            // and replayed: the destructive queue endpoints now check it
            // server-side rather than trusting the client's say-so.
            const response = await axios.post(
                `${baseurl}/validate-password`,
                { password },
                { withCredentials: true }
            );

            if (response.data.valid) {
                onPasswordSubmit();
            } else {
                setError('Invalid password');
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
                setError('Invalid password');
            } else if (status === 500 && err.response?.data?.error) {
                // e.g. the access password is not configured on the server.
                setError(err.response.data.error);
            } else {
                setError('An error occurred while validating the password');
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

    const handleChange = (e) => {
        setPassword(e.target.value);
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
                    {title}
                </Typography>
            </DialogTitle>
            <form onSubmit={handleSubmit} noValidate>
                <DialogContent>
                    <Typography id={descriptionId} variant="body1" component="p" gutterBottom>
                        {description}
                    </Typography>
                    <TextField
                        autoFocus
                        id={inputId}
                        name="password"
                        inputRef={inputRef}
                        margin="dense"
                        label="Password"
                        type="password"
                        fullWidth
                        required
                        value={password}
                        onChange={handleChange}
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
                        Submit
                    </Button>
                </DialogActions>
            </form>
        </Dialog>
    );
};

export default PasswordForm;
