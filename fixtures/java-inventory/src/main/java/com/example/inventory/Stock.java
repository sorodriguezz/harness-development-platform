package com.example.inventory;

/** Units of one product held in one warehouse. */
public record Stock(String sku, int available, int reserved) {

  public Stock {
    if (available < 0 || reserved < 0) {
      throw new IllegalArgumentException("quantities cannot be negative");
    }
  }

  public int free() {
    return available - reserved;
  }
}
