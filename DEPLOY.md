# Rooman ERP — Deployment Guide

## Option A: Run Locally (Test on your laptop)

### Step 1 — Install Node.js
Download from https://nodejs.org → choose "LTS" → install it.

### Step 2 — Open Terminal
- Windows: press `Win + R`, type `cmd`, press Enter
- Mac: open Terminal app

### Step 3 — Go to the ERP folder
```
cd "C:\Users\Sahana\OneDrive\Documents\Claude\Projects\Student erp\rooman-erp"
```

### Step 4 — Install packages
```
npm install
```

### Step 5 — Create the database with sample data
```
node seed.js
```

### Step 6 — Start the server
```
npm start
```

### Step 7 — Open the ERP
Open your browser and go to: **http://localhost:3000**

Login credentials:
| Role | Email | Password |
|------|-------|----------|
| Admin | admin@rooman.net | Admin@123 |
| Coordinator | coord@rooman.net | Coord@123 |
| Trainer | ravi@rooman.net | Trainer@123 |
| Student | riya@rooman.net | Student@123 |

To stop the server: press `Ctrl + C` in the terminal.

---

## Option B: Deploy on a VPS (Live on the internet)

### Recommended: DigitalOcean Droplet
Cost: ~$6/month | Ubuntu 22.04 | 1 GB RAM

### Step 1 — Create a Droplet
1. Go to https://digitalocean.com → Create Droplet
2. Choose Ubuntu 22.04, Basic plan, $6/mo
3. Add your SSH key or use password login
4. Note the droplet's IP address (e.g. 164.90.xxx.xxx)

### Step 2 — Connect to the server
```
ssh root@YOUR_IP
```

### Step 3 — Install Node.js
```
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
node --version
```

### Step 4 — Install PM2 (keeps the app running)
```
npm install -g pm2
```

### Step 5 — Install nginx (web server / reverse proxy)
```
sudo apt install nginx -y
sudo systemctl start nginx
sudo systemctl enable nginx
```

### Step 6 — Upload your ERP files
From your local computer, run:
```
scp -r "C:\Users\Sahana\OneDrive\Documents\Claude\Projects\Student erp\rooman-erp" root@YOUR_IP:/var/www/rooman-erp
```

### Step 7 — Install and seed on the server
```
cd /var/www/rooman-erp
npm install
node seed.js
```

### Step 8 — Start with PM2
```
pm2 start server.js --name rooman-erp
pm2 save
pm2 startup
```

### Step 9 — Configure nginx
```
sudo nano /etc/nginx/sites-available/rooman-erp
```

Paste this (replace YOUR_DOMAIN or use the IP):
```nginx
server {
    listen 80;
    server_name YOUR_DOMAIN_OR_IP;

    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_cache_bypass $http_upgrade;
    }
}
```

Save: `Ctrl+X` → `Y` → Enter

```
sudo ln -s /etc/nginx/sites-available/rooman-erp /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
```

### Step 10 — Open the firewall
```
sudo ufw allow 'Nginx Full'
sudo ufw allow ssh
sudo ufw enable
```

Your ERP is now live at: **http://YOUR_IP**

---

## Optional: Add a domain name + SSL (HTTPS)

### Step 1 — Point your domain to the server IP
In your domain registrar (GoDaddy / Namecheap etc.), add an A record:
- Name: `erp` (or `@` for root)
- Value: YOUR_IP

### Step 2 — Install Certbot (free SSL)
```
sudo apt install certbot python3-certbot-nginx -y
sudo certbot --nginx -d erp.yourdomain.com
```

Follow the prompts. Your site will now run on **https://erp.yourdomain.com**

SSL auto-renews. Done.

---

## Useful commands after deployment

| Task | Command |
|------|---------|
| Check if app is running | `pm2 status` |
| View live logs | `pm2 logs rooman-erp` |
| Restart app | `pm2 restart rooman-erp` |
| Update code & restart | `git pull && pm2 restart rooman-erp` |
| Reset database | `node seed.js` (WARNING: clears all data) |

---

## Environment variables (optional, for production)

Create a `.env` file in the rooman-erp folder:
```
JWT_SECRET=your-very-long-random-secret-here
PORT=3000
```

Generate a secure secret:
```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## File locations on the server

| Item | Path |
|------|------|
| App files | `/var/www/rooman-erp/` |
| Database (SQLite) | `/var/www/rooman-erp/rooman_erp.db` |
| nginx config | `/etc/nginx/sites-available/rooman-erp` |
| PM2 logs | `~/.pm2/logs/` |

**Backup the database regularly:**
```
cp /var/www/rooman-erp/rooman_erp.db /root/backups/rooman_erp_$(date +%Y%m%d).db
```
