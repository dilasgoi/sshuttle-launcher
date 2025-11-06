const blessed = require('blessed');
const { spawn } = require('child_process');
const fs = require('fs').promises;
const EventEmitter = require('events');

// Performance monitoring
const perf = {
  startTime: Date.now(),
  renders: 0,
  connections: 0,
  memoryBaseline: process.memoryUsage().heapUsed,

  log() {
    const uptime = ((Date.now() - this.startTime) / 1000).toFixed(2);
    const memUsed = ((process.memoryUsage().heapUsed - this.memoryBaseline) / 1024 / 1024).toFixed(2);
    return `Uptime: ${uptime}s | Renders: ${this.renders} | Connections: ${this.connections} | Memory: ${memUsed}MB`;
  }
};

// Circular buffer for output management (prevents memory leak)
class CircularBuffer {
  constructor(maxSize = 1000) {
    this.buffer = [];
    this.maxSize = maxSize;
  }

  push(item) {
    this.buffer.push(item);
    if (this.buffer.length > this.maxSize) {
      this.buffer.shift();
    }
  }

  getContent() {
    return this.buffer.join('\n');
  }

  clear() {
    this.buffer = [];
  }
}

// Connection manager with event-driven architecture
class ConnectionManager extends EventEmitter {
  constructor() {
    super();
    this.processes = new Map();
    this.states = new Map();
  }

  async checkSSH(username, server) {
    return new Promise((resolve) => {
      // Direct spawn without shell for better performance
      const proc = spawn('ssh', ['-q', '-o', 'ConnectTimeout=5', `${username}@${server}`, 'exit']);

      const timeout = setTimeout(() => {
        proc.kill();
        resolve(false);
      }, 6000);

      proc.on('exit', (code) => {
        clearTimeout(timeout);
        resolve(code === 0);
      });

      proc.on('error', () => {
        clearTimeout(timeout);
        resolve(false);
      });
    });
  }

  async connect(entry) {
    const { username, sshserver } = entry;
    const key = sshserver;

    try {
      // Check SSH connectivity first
      const isReachable = await this.checkSSH(username, sshserver);
      if (!isReachable) {
        this.emit('error', key, `SSH connection to ${sshserver} failed`);
        return false;
      }

      // Direct spawn without shell wrapper
      const args = ['-x', sshserver, '-r', `${username}@${sshserver}`, '-N'];
      const proc = spawn('sshuttle', args, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      this.processes.set(key, proc);
      this.states.set(key, 'connecting');

      // Event-driven monitoring (no polling!)
      proc.on('spawn', () => {
        // Connection successful
        setTimeout(() => {
          if (this.processes.has(key)) {
            this.states.set(key, 'connected');
            this.emit('connected', key);
            perf.connections++;
          }
        }, 500);
      });

      proc.on('error', (err) => {
        this.cleanup(key);
        this.emit('error', key, err.message);
      });

      proc.on('exit', (code) => {
        this.cleanup(key);
        this.emit('disconnected', key, code);
      });

      return true;
    } catch (err) {
      this.emit('error', key, err.message);
      return false;
    }
  }

  disconnect(key) {
    const proc = this.processes.get(key);
    if (proc) {
      try {
        // Kill the process group
        process.kill(-proc.pid, 'SIGTERM');
        setTimeout(() => {
          if (this.processes.has(key)) {
            process.kill(-proc.pid, 'SIGKILL');
          }
        }, 2000);
      } catch (err) {
        // Process may already be dead
      }
      this.cleanup(key);
      this.emit('disconnected', key, 0);
    }
  }

  cleanup(key) {
    this.processes.delete(key);
    this.states.delete(key);
  }

  isConnected(key) {
    return this.states.get(key) === 'connected';
  }

  cleanupAll() {
    for (const [key] of this.processes) {
      this.disconnect(key);
    }
  }
}

// Optimized UI manager with debounced rendering
class UIManager {
  constructor(screen, outputBuffer) {
    this.screen = screen;
    this.outputBuffer = outputBuffer;
    this.buttons = new Map();
    this.renderTimer = null;
    this.renderDelay = 16; // 60fps
    this.needsRender = false;
  }

  scheduleRender() {
    this.needsRender = true;
    if (!this.renderTimer) {
      this.renderTimer = setTimeout(() => {
        if (this.needsRender) {
          this.screen.render();
          perf.renders++;
          this.needsRender = false;
        }
        this.renderTimer = null;
      }, this.renderDelay);
    }
  }

  createButtons(config, connectionManager, outputBox) {
    const buttonWidth = Math.floor(this.screen.width / config.length);
    const buttonHeight = Math.floor(this.screen.height / 2);

    config.forEach((entry, index) => {
      const key = entry.sshserver;
      let button = this.buttons.get(key);

      if (!button) {
        // Create new button
        button = blessed.box({
          top: 0,
          left: index * buttonWidth,
          width: buttonWidth,
          height: buttonHeight,
          content: `Server: ${entry.sshserver}\nUser: ${entry.username}`,
          align: 'center',
          valign: 'middle',
          style: {
            bg: 'red',
            fg: 'white',
            border: { fg: '#f0f0f0' }
          },
          tags: true,
          border: { type: 'line' },
          mouse: true
        });

        button.on('click', () => this.handleButtonClick(entry, connectionManager, outputBox));
        this.screen.append(button);
        this.buttons.set(key, button);
      } else {
        // Update existing button position
        button.left = index * buttonWidth;
        button.width = buttonWidth;
        button.height = buttonHeight;
      }
    });

    this.scheduleRender();
  }

  async handleButtonClick(entry, connectionManager, outputBox) {
    const key = entry.sshserver;

    if (connectionManager.isConnected(key)) {
      connectionManager.disconnect(key);
    } else {
      this.updateButton(key, 'yellow', 'Connecting...');
      this.addOutput(`Connecting to ${key}...`);
      await connectionManager.connect(entry);
    }
  }

  updateButton(key, color, content) {
    const button = this.buttons.get(key);
    if (button) {
      button.style.bg = color;
      if (content) {
        button.setContent(content);
      }
      this.scheduleRender();
    }
  }

  addOutput(message) {
    const timestamp = new Date().toLocaleTimeString();
    this.outputBuffer.push(`[${timestamp}] ${message}`);
    this.scheduleRender();
  }

  updateOutputBox(outputBox) {
    outputBox.setContent(this.outputBuffer.getContent() + '\n\n' + perf.log());
    this.scheduleRender();
  }

  handleResize(config) {
    const buttonWidth = Math.floor(this.screen.width / config.length);
    const buttonHeight = Math.floor(this.screen.height / 2);

    // Efficient update: just change dimensions, don't recreate
    this.buttons.forEach((button, key) => {
      const index = config.findIndex(e => e.sshserver === key);
      if (index !== -1) {
        button.left = index * buttonWidth;
        button.width = buttonWidth;
        button.height = buttonHeight;
      }
    });

    this.scheduleRender();
  }

  cleanup() {
    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
    }
  }
}

// Main application
async function main() {
  let config;
  let screen;
  let connectionManager;
  let uiManager;

  try {
    // Async file I/O (non-blocking)
    const configData = await fs.readFile('config.json', 'utf8');
    config = JSON.parse(configData);

    if (!Array.isArray(config) || config.length === 0) {
      console.error('Error: config.json must contain an array of server configurations');
      process.exit(1);
    }
  } catch (err) {
    console.error(`Error loading config: ${err.message}`);
    process.exit(1);
  }

  // Initialize screen
  screen = blessed.screen({
    smartCSR: true,
    mouse: true,
    fullUnicode: true,
    dockBorders: true,
    fastCSR: true // Enable fast CSR for better performance
  });

  // Create output box with scrolling
  const outputBox = blessed.box({
    top: '50%',
    left: 0,
    width: '100%',
    height: '50%',
    tags: true,
    border: { type: 'line' },
    scrollable: true,
    alwaysScroll: true,
    scrollbar: {
      ch: ' ',
      inverse: true
    },
    keys: true,
    vi: true,
    mouse: true
  });
  screen.append(outputBox);

  // Initialize managers
  const outputBuffer = new CircularBuffer(1000);
  connectionManager = new ConnectionManager();
  uiManager = new UIManager(screen, outputBuffer);

  // Setup event listeners for connection manager
  connectionManager.on('connected', (key) => {
    uiManager.updateButton(key, 'green', `Connected to ${key}`);
    uiManager.addOutput(`Connected to ${key}`);
    uiManager.updateOutputBox(outputBox);
  });

  connectionManager.on('disconnected', (key, code) => {
    uiManager.updateButton(key, 'red', `Server: ${key}\nUser: ${config.find(e => e.sshserver === key)?.username}`);
    uiManager.addOutput(`Disconnected from ${key} (exit code: ${code})`);
    uiManager.updateOutputBox(outputBox);
  });

  connectionManager.on('error', (key, error) => {
    uiManager.updateButton(key, 'red', `Error: ${key}`);
    uiManager.addOutput(`Error with ${key}: ${error}`);
    uiManager.updateOutputBox(outputBox);
  });

  // Create initial buttons
  uiManager.createButtons(config, connectionManager, outputBox);

  // Optimized resize handling
  screen.on('resize', () => {
    uiManager.handleResize(config);
  });

  // Graceful shutdown with resource cleanup
  const shutdown = () => {
    uiManager.addOutput('Shutting down...');
    uiManager.updateOutputBox(outputBox);
    uiManager.scheduleRender();

    setTimeout(() => {
      connectionManager.cleanupAll();
      uiManager.cleanup();
      screen.destroy();
      process.exit(0);
    }, 500);
  };

  screen.key(['escape', 'q', 'C-c'], shutdown);

  // Handle process termination
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  // Initial render
  uiManager.addOutput('SSHuttle Launcher started (optimized version)');
  uiManager.addOutput(`Loaded ${config.length} server configurations`);
  uiManager.updateOutputBox(outputBox);
  screen.render();

  // Performance metrics update (every 5 seconds)
  setInterval(() => {
    uiManager.updateOutputBox(outputBox);
  }, 5000);

} catch (err) {
  console.error(`Fatal error: ${err.message}`);
  console.error(err.stack);
  process.exit(1);
}

// Start the application
main().catch(err => {
  console.error(`Unhandled error: ${err.message}`);
  process.exit(1);
});
