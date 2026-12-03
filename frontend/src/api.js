const getApiBase = () => {
    const envUrl = import.meta.env.VITE_API_URL?.trim();
    if (envUrl) {
        return envUrl.replace(/\/+$/, '');
    }

    if (typeof window === 'undefined') {
        return 'http://localhost:3000';
    }

    const { hostname, origin } = window.location;

    if (hostname === 'localhost' || hostname === '127.0.0.1') {
        return 'http://localhost:3000';
    }

    if (hostname.includes('devtunnels.ms')) {
        return origin.replace('-5173.', '-3000.');
    }

    return 'https://api.shashreek.com.np';
};

export const API_BASE = getApiBase();

export const apiUrl = (path) => {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    return `${API_BASE}${cleanPath}`;
};