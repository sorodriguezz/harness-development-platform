package com.example.inventory;

/** Reserves units without ever promising more than what is free. */
public class StockService {

  private final StockRepository repository;

  public StockService(StockRepository repository) {
    this.repository = repository;
  }

  public boolean reserve(String sku, int units) {
    if (units <= 0) {
      return false;
    }
    Stock stock = repository.find(sku).orElse(null);
    if (stock == null || stock.free() < units) {
      return false;
    }
    repository.save(new Stock(stock.sku(), stock.available(), stock.reserved() + units));
    return true;
  }

  private void audit(String sku) {
  }
}
