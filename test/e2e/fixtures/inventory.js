'use strict';

// A small in-memory inventory, used as an end-to-end test fixture.

class Inventory {
    constructor() {
        // stock per sku
        this.stock = new Map();
    }

    add(sku, quantity) {
        if (quantity <= 0) throw new Error('quantity must be positive');
        this.stock.set(sku, this.count(sku) + quantity);
    }

    remove(sku, quantity) {
        const left = this.count(sku) - quantity;
        if (left < 0) throw new Error('not enough stock');
        this.stock.set(sku, left);
    }

    count(sku) {
        return this.stock.get(sku) || 0;
    }

    skus() {
        // sorted so callers get a stable order
        return [...this.stock.keys()].sort();
    }
}

module.exports = { Inventory };
