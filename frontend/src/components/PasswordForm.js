import React, { useEffect, useState } from 'react';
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

    useEffect(() => {
        if (open) {
            setPassword('');
            setError('');
        }
    }, [open]);
    
    const handleSubmit = async (e) => {
        e.preventDefault();
        try {
            const response = await axios.post(`${baseurl}/validate-password`, { password });
            
            if (response.data.valid) {
                onPasswordSubmit();
            } else {
                setError('Invalid password');
            }
        } catch (error) {
            setError('An error occurred while validating the password');
        }
    };

    const handleClose = () => {
        if (onCancel) {
            onCancel();
        }
    };

    return (
        <Dialog open={open} onClose={handleClose}>
            <DialogTitle>
                <Typography variant="h6" component="div" className="password-form-title">
                    {title}
                </Typography>
            </DialogTitle>
            <DialogContent>
                <Typography variant="body1" component="p" gutterBottom>
                    {description}
                </Typography>
                <form onSubmit={handleSubmit}>
                    <TextField
                        autoFocus
                        margin="dense"
                        label="Password"
                        type="password"
                        fullWidth
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        error={!!error}
                        helperText={error}
                    />
                    <DialogActions>
                        {onCancel && (
                            <Button onClick={onCancel} color="inherit">
                                Cancel
                            </Button>
                        )}
                        <Button type="submit" color="primary" variant="contained">
                            Submit
                        </Button>
                    </DialogActions>
                </form>
            </DialogContent>
        </Dialog>
    );
};

export default PasswordForm;