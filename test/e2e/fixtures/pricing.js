'use strict';

// Price helpers, used as an end-to-end test fixture.

function total(items) {
    // sum of price times quantity
    return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}

function withTax(amount, rate) {
    return Math.round(amount * (1 + rate) * 100) / 100;
}

module.exports = { total, withTax };
