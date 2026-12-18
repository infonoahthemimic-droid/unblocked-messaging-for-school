
const express = require('express');

const app = express();

app.set('trust proxy', 1);

app.use(express.json());

const PORT = process.env.PORT || 3000;
const DISCORD_WEBHOOK = process.env.DISCORD_WEBHOOK;

// Visitor tracking middleware
app.use(async (req, res, next) => {
    // Ignore common static assets
    if (/\.(css|js|png|jpg|jpeg|gif|svg|ico|woff2?)$/i.test(req.path)) {
        return next();
    }

    const forwardedFor = req.headers['x-forwarded-for'];

const visitorIP = forwardedFor
    ? forwardedFor.split(',')[0].trim()
    : req.socket.remoteAddress || 'Unknown';
    const page = req.originalUrl;
    const browser = req.get('user-agent') || 'Unknown';
    const timestamp = new Date().toISOString();

    console.log('New visitor:', visitorIP, page);

    if (!DISCORD_WEBHOOK) {
        console.error('Discord webhook is not configured!');
        return next();
    }

    const embed = {
        title: '🌐 New Website Visitor!',
        color: 5793266,
        fields: [
            {
                name: '📍 IP Address',
                value: visitorIP.slice(0, 1024),
                inline: true
            },
            {
                name: '📄 Page Visited',
                value: page.slice(0, 1024),
                inline: true
            },
            {
                name: '💻 Browser / Device',
                value: browser.slice(0, 1024)
            }
        ],
        timestamp: timestamp,
        footer: {
            text: 'Website Visitor Tracker'
        }
    };

    try {
        const response = await fetch(DISCORD_WEBHOOK, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                embeds: [embed],
                allowed_mentions: { parse: [] }
            })
        });

        if (!response.ok) {
            console.error('Discord notification failed:', response.status);
        }
    } catch (error) {
        console.error('Discord error:', error.message);
    }

    next();
});

// Homepage
app.get('/', (req, res) => {
    res.send('Welcome to my website!');
});

// Health check
app.get('/health', (req, res) => {
    res.send('Website is online!');
});

// Start server
app.listen(PORT, () => {
    console.log(`Website running on port ${PORT}`);
});
