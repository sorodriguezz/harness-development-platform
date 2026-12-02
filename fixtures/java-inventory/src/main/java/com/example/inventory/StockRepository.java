package com.example.inventory;

import java.util.Optional;

public interface StockRepository {

  Optional<Stock> find(String sku);

  void save(Stock stock);
}
