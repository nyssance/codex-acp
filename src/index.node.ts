#!/usr/bin/env node

// The entry of the Node build. The Bun members the adapter reads are installed before the adapter loads.
import "./alwith/node/install";
import "./index";
