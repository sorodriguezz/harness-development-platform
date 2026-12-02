package com.example.inventory;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.HashMap;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.Test;

class StockServiceTest {

  private final Map<String, Stock> stored = new HashMap<>();
  private final StockService service = new StockService(new StockRepository() {
    @Override
    public Optional<Stock> find(String sku) {
      return Optional.ofNullable(stored.get(sku));
    }

    @Override
    public void save(Stock stock) {
      stored.put(stock.sku(), stock);
    }
  });

  @Test
  void reservesWhatIsFree() {
    stored.put("A-1", new Stock("A-1", 5, 2));
    assertTrue(service.reserve("A-1", 3));
  }

  @Test
  void refusesMoreThanWhatIsFree() {
    stored.put("A-1", new Stock("A-1", 5, 2));
    assertFalse(service.reserve("A-1", 4));
  }
}
