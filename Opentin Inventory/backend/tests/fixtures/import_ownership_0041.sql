BEGIN TRANSACTION;
CREATE TABLE alembic_version (
	version_num VARCHAR(32) NOT NULL, 
	CONSTRAINT alembic_version_pkc PRIMARY KEY (version_num)
);
INSERT INTO "alembic_version" VALUES('20261023_0041');
CREATE TABLE allocation_lines (
	id INTEGER NOT NULL, 
	allocation_id INTEGER NOT NULL, 
	order_id INTEGER NOT NULL, 
	order_line_id INTEGER NOT NULL, 
	item_id INTEGER NOT NULL, 
	inventory_item_location_id INTEGER, 
	sku VARCHAR(120), 
	barcode VARCHAR(120), 
	description TEXT, 
	warehouse VARCHAR(120), 
	inventory_location VARCHAR(200), 
	quantity_ordered NUMERIC(14, 3) NOT NULL, 
	quantity_previously_allocated NUMERIC(14, 3) NOT NULL, 
	quantity_to_allocate NUMERIC(14, 3) NOT NULL, 
	quantity_allocated_after NUMERIC(14, 3) NOT NULL, 
	in_stock_before NUMERIC(14, 3) NOT NULL, 
	allocated_before NUMERIC(14, 3) NOT NULL, 
	sellable_before NUMERIC(14, 3) NOT NULL, 
	allocated_after NUMERIC(14, 3) NOT NULL, 
	sellable_after NUMERIC(14, 3) NOT NULL, 
	shortage_quantity NUMERIC(14, 3) NOT NULL, 
	status VARCHAR(40) NOT NULL, 
	notes TEXT, 
	auto_allocated BOOLEAN NOT NULL, 
	allocation_source VARCHAR(40) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(allocation_id) REFERENCES allocations (id), 
	FOREIGN KEY(order_id) REFERENCES orders (id), 
	FOREIGN KEY(order_line_id) REFERENCES order_items (id), 
	FOREIGN KEY(item_id) REFERENCES inventory_items (id), 
	FOREIGN KEY(inventory_item_location_id) REFERENCES inventory_item_locations (id)
);
CREATE TABLE allocations (
	id INTEGER NOT NULL, 
	allocation_number VARCHAR(40) NOT NULL, 
	status VARCHAR(40) NOT NULL, 
	allocation_type VARCHAR(40) NOT NULL, 
	order_id INTEGER, 
	woo_order_id INTEGER, 
	woo_order_number VARCHAR(120), 
	notes TEXT, 
	created_by VARCHAR(120), 
	auto_allocated BOOLEAN NOT NULL, 
	allocation_source VARCHAR(40) NOT NULL, 
	posted_at DATETIME, 
	cancelled_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(order_id) REFERENCES orders (id)
);
CREATE TABLE auth_throttles (
	id INTEGER NOT NULL, 
	throttle_key VARCHAR(80) NOT NULL, 
	failed_attempt_count INTEGER NOT NULL, 
	locked_until DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);
CREATE TABLE cycle_count_lines (
	id INTEGER NOT NULL, 
	cycle_count_id INTEGER NOT NULL, 
	item_id INTEGER NOT NULL, 
	inventory_item_location_id INTEGER, 
	sku VARCHAR(120), 
	barcode VARCHAR(120), 
	description VARCHAR(500), 
	warehouse VARCHAR(120) NOT NULL, 
	inventory_location VARCHAR(200), 
	system_quantity NUMERIC(14, 3) NOT NULL, 
	counted_quantity NUMERIC(14, 3) NOT NULL, 
	variance_quantity NUMERIC(14, 3) NOT NULL, 
	unit_cost NUMERIC(12, 2), 
	variance_value NUMERIC(14, 2) NOT NULL, 
	notes TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(cycle_count_id) REFERENCES cycle_counts (id), 
	FOREIGN KEY(item_id) REFERENCES inventory_items (id), 
	FOREIGN KEY(inventory_item_location_id) REFERENCES inventory_item_locations (id)
);
CREATE TABLE cycle_counts (
	id INTEGER NOT NULL, 
	count_number VARCHAR(80) NOT NULL, 
	status VARCHAR(40) NOT NULL, 
	warehouse VARCHAR(120) NOT NULL, 
	inventory_location VARCHAR(200), 
	count_type VARCHAR(40) NOT NULL, 
	notes TEXT, 
	created_by VARCHAR(120), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	posted_at DATETIME, 
	PRIMARY KEY (id)
);
CREATE TABLE fulfillment_lines (
	id INTEGER NOT NULL, 
	fulfillment_id INTEGER NOT NULL, 
	order_id INTEGER NOT NULL, 
	order_line_id INTEGER NOT NULL, 
	item_id INTEGER NOT NULL, 
	inventory_item_location_id INTEGER, 
	sku VARCHAR(120), 
	barcode VARCHAR(120), 
	description TEXT, 
	warehouse VARCHAR(120), 
	inventory_location VARCHAR(200), 
	quantity_ordered NUMERIC(14, 3) NOT NULL, 
	quantity_allocated NUMERIC(14, 3) NOT NULL, 
	quantity_picked NUMERIC(14, 3) NOT NULL, 
	quantity_previously_fulfilled NUMERIC(14, 3) NOT NULL, 
	quantity_to_fulfill NUMERIC(14, 3) NOT NULL, 
	unit_cost NUMERIC(12, 2), 
	quantity_fulfilled_after NUMERIC(14, 3) NOT NULL, 
	remaining_to_fulfill NUMERIC(14, 3) NOT NULL, 
	in_stock_before NUMERIC(14, 3) NOT NULL, 
	allocated_before NUMERIC(14, 3) NOT NULL, 
	sellable_before NUMERIC(14, 3) NOT NULL, 
	in_stock_after NUMERIC(14, 3) NOT NULL, 
	allocated_after NUMERIC(14, 3) NOT NULL, 
	sellable_after NUMERIC(14, 3) NOT NULL, 
	status VARCHAR(40) NOT NULL, 
	notes TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(fulfillment_id) REFERENCES fulfillments (id), 
	FOREIGN KEY(order_id) REFERENCES orders (id), 
	FOREIGN KEY(order_line_id) REFERENCES order_items (id), 
	FOREIGN KEY(item_id) REFERENCES inventory_items (id), 
	FOREIGN KEY(inventory_item_location_id) REFERENCES inventory_item_locations (id)
);
CREATE TABLE fulfillments (
	id INTEGER NOT NULL, 
	fulfillment_number VARCHAR(40) NOT NULL, 
	status VARCHAR(40) NOT NULL, 
	fulfillment_type VARCHAR(40) NOT NULL, 
	order_id INTEGER, 
	woo_order_id INTEGER, 
	woo_order_number VARCHAR(120), 
	notes TEXT, 
	created_by VARCHAR(120), 
	posted_at DATETIME, 
	cancelled_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(order_id) REFERENCES orders (id)
);
CREATE TABLE google_reports_configuration (
	id INTEGER NOT NULL, 
	client_id_ciphertext TEXT NOT NULL, 
	client_secret_ciphertext TEXT NOT NULL, 
	refresh_token_ciphertext TEXT NOT NULL, 
	folder_id VARCHAR(255) NOT NULL, 
	updated_by VARCHAR(120) NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT ck_google_reports_configuration_singleton CHECK (id = 1)
);
CREATE TABLE import_errors (
	id INTEGER NOT NULL, 
	import_job_id INTEGER NOT NULL, 
	row_number INTEGER, 
	sku VARCHAR(120), 
	barcode VARCHAR(120), 
	error_message TEXT, 
	error_code VARCHAR(100), 
	field_name VARCHAR(120), 
	invalid_value TEXT, 
	blocking BOOLEAN NOT NULL, 
	suggested_action TEXT, 
	raw_row JSON, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(import_job_id) REFERENCES import_jobs (id)
);
CREATE TABLE import_jobs (
	id INTEGER NOT NULL, 
	file_name VARCHAR(300), 
	import_type VARCHAR(80), 
	file_sha256 VARCHAR(64), 
	preview_id VARCHAR(36), 
	outcome VARCHAR(80), 
	idempotency_key VARCHAR(120), 
	options_json JSON, 
	result_json JSON, 
	total_rows INTEGER NOT NULL, 
	successful_rows INTEGER NOT NULL, 
	failed_rows INTEGER NOT NULL, 
	created_rows INTEGER NOT NULL, 
	updated_rows INTEGER NOT NULL, 
	unchanged_rows INTEGER NOT NULL, 
	excluded_rows INTEGER NOT NULL, 
	starting_units NUMERIC(14, 3) NOT NULL, 
	duration_ms INTEGER, 
	status VARCHAR(80), 
	created_by VARCHAR(120), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	completed_at DATETIME, 
	PRIMARY KEY (id)
);
CREATE TABLE import_mapping_profiles (
	id INTEGER NOT NULL, 
	name VARCHAR(160) NOT NULL, 
	outcome VARCHAR(80) NOT NULL, 
	source_signature VARCHAR(64) NOT NULL, 
	source_headers JSON NOT NULL, 
	mapping_json JSON NOT NULL, 
	created_by VARCHAR(120) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_import_mapping_profiles_actor_outcome_name UNIQUE (created_by, outcome, name)
);
CREATE TABLE import_preview_rows (
	id INTEGER NOT NULL, 
	preview_id VARCHAR(36) NOT NULL, 
	row_number INTEGER NOT NULL, 
	sku VARCHAR(120), 
	barcode VARCHAR(120), 
	product_name VARCHAR(500), 
	source_data JSON NOT NULL, 
	normalized_data JSON NOT NULL, 
	corrected_data JSON NOT NULL, 
	existing_item_id INTEGER, 
	source_item_hash VARCHAR(64), 
	proposed_changes JSON NOT NULL, 
	issues_json JSON NOT NULL, 
	state VARCHAR(80) NOT NULL, 
	match_method VARCHAR(80), 
	excluded BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_import_preview_rows_preview_row UNIQUE (preview_id, row_number), 
	FOREIGN KEY(preview_id) REFERENCES import_previews (id) ON DELETE CASCADE, 
	FOREIGN KEY(existing_item_id) REFERENCES inventory_items (id)
);
CREATE TABLE import_previews (
	id VARCHAR(36) NOT NULL, 
	outcome VARCHAR(80) NOT NULL, 
	file_name VARCHAR(300) NOT NULL, 
	file_sha256 VARCHAR(64) NOT NULL, 
	source_file_text TEXT NOT NULL, 
	schema_version VARCHAR(40) NOT NULL, 
	source_headers JSON NOT NULL, 
	source_columns_json JSON NOT NULL, 
	mapping_json JSON NOT NULL, 
	options_json JSON NOT NULL, 
	summary_json JSON NOT NULL, 
	status VARCHAR(80) NOT NULL, 
	commit_idempotency_key VARCHAR(120), 
	result_json JSON, 
	import_job_id INTEGER, 
	created_by VARCHAR(120) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	expires_at DATETIME NOT NULL, 
	committed_at DATETIME, 
	PRIMARY KEY (id), 
	FOREIGN KEY(import_job_id) REFERENCES import_jobs (id)
);
CREATE TABLE inventory_audit_events (
	id INTEGER NOT NULL, 
	item_id INTEGER NOT NULL, 
	sku VARCHAR(120), 
	barcode VARCHAR(120), 
	event_type VARCHAR(80) NOT NULL, 
	quantity_delta NUMERIC(14, 3) NOT NULL, 
	previous_in_stock NUMERIC(14, 3) NOT NULL, 
	new_in_stock NUMERIC(14, 3) NOT NULL, 
	previous_allocated NUMERIC(14, 3) NOT NULL, 
	new_allocated NUMERIC(14, 3) NOT NULL, 
	previous_sellable NUMERIC(14, 3) NOT NULL, 
	new_sellable NUMERIC(14, 3) NOT NULL, 
	warehouse VARCHAR(120), 
	inventory_location VARCHAR(200), 
	reference_type VARCHAR(80), 
	reference_id INTEGER, 
	reference_number VARCHAR(120), 
	notes TEXT, 
	created_by VARCHAR(120), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(item_id) REFERENCES inventory_items (id)
);
CREATE TABLE inventory_item_locations (
	id INTEGER NOT NULL, 
	inventory_item_id INTEGER NOT NULL, 
	location_id INTEGER, 
	client VARCHAR(120), 
	warehouse VARCHAR(120), 
	inventory_location VARCHAR(200), 
	location_code VARCHAR(120), 
	location_name VARCHAR(200), 
	is_default_location BOOLEAN NOT NULL, 
	in_stock NUMERIC(14, 3) NOT NULL, 
	allocated NUMERIC(14, 3) NOT NULL, 
	sellable NUMERIC(14, 3) NOT NULL, 
	on_order NUMERIC(14, 3) NOT NULL, 
	par_level NUMERIC(14, 3), 
	under_par BOOLEAN NOT NULL, 
	active BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT ck_inventory_item_locations_in_stock_nonnegative CHECK (in_stock >= 0), 
	CONSTRAINT ck_inventory_item_locations_allocated_nonnegative CHECK (allocated >= 0), 
	CONSTRAINT ck_inventory_item_locations_allocated_lte_stock CHECK (allocated <= in_stock), 
	CONSTRAINT ck_inventory_item_locations_sellable_nonnegative CHECK (sellable >= 0), 
	CONSTRAINT uq_inventory_item_locations_item_location UNIQUE (inventory_item_id, location_id), 
	FOREIGN KEY(inventory_item_id) REFERENCES inventory_items (id), 
	FOREIGN KEY(location_id) REFERENCES inventory_locations (id)
);
CREATE TABLE "inventory_items" (
	id INTEGER NOT NULL, 
	client VARCHAR(120), 
	woo_product_id INTEGER, 
	woo_variation_id INTEGER, 
	woo_product_type VARCHAR(40), 
	woo_name VARCHAR(500), 
	woo_parent_name VARCHAR(500), 
	woo_variation_attributes JSON, 
	woo_permalink VARCHAR(1000), 
	woo_status VARCHAR(80), 
	woo_manage_stock BOOLEAN, 
	woo_stock_status VARCHAR(80), 
	woo_stock_quantity_snapshot NUMERIC(14, 3), 
	woo_last_synced_at DATETIME, 
	woo_sync_status VARCHAR(80), 
	woo_sync_error TEXT, 
	sku VARCHAR(120), 
	barcode VARCHAR(120), 
	description TEXT, 
	category VARCHAR(200), 
	unit_of_measurement VARCHAR(50), 
	warehouse VARCHAR(120), 
	inventory_location VARCHAR(200), 
	default_location VARCHAR(200), 
	in_stock NUMERIC(14, 3) NOT NULL, 
	allocated NUMERIC(14, 3) NOT NULL, 
	sellable NUMERIC(14, 3) NOT NULL, 
	under_par BOOLEAN NOT NULL, 
	on_order NUMERIC(14, 3) NOT NULL, 
	manufacturer VARCHAR(200), 
	manufacturer_website VARCHAR(500), 
	recommended_retail_price NUMERIC(12, 2), 
	sales_price NUMERIC(12, 2), 
	unit_cost NUMERIC(12, 2), 
	weight NUMERIC(12, 3), 
	default_econ_order NUMERIC(14, 3), 
	default_lead_time_days INTEGER, 
	par_level NUMERIC(14, 3), 
	assembly BOOLEAN NOT NULL, 
	serializable BOOLEAN NOT NULL, 
	track_lot BOOLEAN NOT NULL, 
	perishable BOOLEAN NOT NULL, 
	reorder BOOLEAN NOT NULL, 
	storage_length NUMERIC(12, 3), 
	storage_width NUMERIC(12, 3), 
	storage_height NUMERIC(12, 3), 
	storage_volume NUMERIC(14, 3), 
	brand VARCHAR(200), 
	tags TEXT, 
	image_url VARCHAR(1000), 
	active BOOLEAN NOT NULL, 
	non_inventory BOOLEAN NOT NULL, 
	source VARCHAR(60), 
	created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
	updated_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT ck_inventory_items_allocated_nonnegative CHECK (allocated >= 0), 
	CONSTRAINT ck_inventory_items_in_stock_nonnegative CHECK (in_stock >= 0), 
	CONSTRAINT ck_inventory_items_allocated_lte_stock CHECK (allocated <= in_stock), 
	CONSTRAINT ck_inventory_items_sellable_nonnegative CHECK (sellable >= 0)
);
CREATE TABLE inventory_locations (
	id INTEGER NOT NULL, 
	client VARCHAR(120), 
	warehouse VARCHAR(120), 
	location_code VARCHAR(120), 
	location_name VARCHAR(200), 
	description VARCHAR(500), 
	zone VARCHAR(120), 
	aisle VARCHAR(80), 
	rack VARCHAR(80), 
	shelf VARCHAR(80), 
	bin VARCHAR(80), 
	is_default BOOLEAN NOT NULL, 
	active BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_inventory_locations_client_warehouse_code UNIQUE (client, warehouse, location_code)
);
CREATE TABLE inventory_transfer_lines (
	id INTEGER NOT NULL, 
	transfer_id INTEGER NOT NULL, 
	inventory_item_id INTEGER NOT NULL, 
	sku VARCHAR(120), 
	barcode VARCHAR(120), 
	description TEXT, 
	quantity NUMERIC(14, 3) NOT NULL, 
	from_inventory_item_location_id INTEGER NOT NULL, 
	to_inventory_item_location_id INTEGER, 
	from_warehouse VARCHAR(120), 
	from_inventory_location VARCHAR(200), 
	to_warehouse VARCHAR(120), 
	to_inventory_location VARCHAR(200), 
	notes TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(transfer_id) REFERENCES inventory_transfers (id), 
	FOREIGN KEY(inventory_item_id) REFERENCES inventory_items (id), 
	FOREIGN KEY(from_inventory_item_location_id) REFERENCES inventory_item_locations (id), 
	FOREIGN KEY(to_inventory_item_location_id) REFERENCES inventory_item_locations (id)
);
CREATE TABLE inventory_transfers (
	id INTEGER NOT NULL, 
	transfer_number VARCHAR(80) NOT NULL, 
	status VARCHAR(40) NOT NULL, 
	from_warehouse VARCHAR(120), 
	from_inventory_location VARCHAR(200), 
	to_warehouse VARCHAR(120), 
	to_inventory_location VARCHAR(200), 
	notes TEXT, 
	created_by VARCHAR(120), 
	committed_at DATETIME, 
	cancelled_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);
CREATE TABLE item_import_changes (
	id INTEGER NOT NULL, 
	import_job_id INTEGER NOT NULL, 
	preview_id VARCHAR(36) NOT NULL, 
	item_id INTEGER NOT NULL, 
	sku VARCHAR(120), 
	field_name VARCHAR(120) NOT NULL, 
	previous_value JSON, 
	new_value JSON, 
	source_filename VARCHAR(300), 
	outcome VARCHAR(80) NOT NULL, 
	mapping_profile_id INTEGER, 
	created_by VARCHAR(120) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(import_job_id) REFERENCES import_jobs (id), 
	FOREIGN KEY(item_id) REFERENCES inventory_items (id), 
	FOREIGN KEY(mapping_profile_id) REFERENCES import_mapping_profiles (id)
);
CREATE TABLE item_notes (
	id INTEGER NOT NULL, 
	inventory_item_id INTEGER NOT NULL, 
	note TEXT NOT NULL, 
	note_type VARCHAR(80), 
	created_by VARCHAR(120), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(inventory_item_id) REFERENCES inventory_items (id)
);
CREATE TABLE metric_cache (
	cache_key VARCHAR(64) NOT NULL, 
	namespace VARCHAR(80) NOT NULL, 
	params JSON NOT NULL, 
	source_version BIGINT NOT NULL, 
	payload JSON NOT NULL, 
	generated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	refresh_requested_at DATETIME, 
	PRIMARY KEY (cache_key)
);
CREATE TABLE metric_versions (
	id INTEGER NOT NULL, 
	version BIGINT NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);
CREATE TABLE order_items (
	id INTEGER NOT NULL, 
	order_id INTEGER NOT NULL, 
	woo_order_item_id INTEGER, 
	woo_product_id INTEGER, 
	woo_variation_id INTEGER, 
	inventory_item_id INTEGER, 
	substituted_from_inventory_item_id INTEGER, 
	substitution_reason TEXT, 
	substituted_by VARCHAR(120), 
	substituted_at DATETIME, 
	line_number INTEGER, 
	sku VARCHAR(120), 
	barcode VARCHAR(120), 
	description TEXT, 
	name TEXT, 
	quantity_ordered NUMERIC(14, 3) NOT NULL, 
	quantity_allocated NUMERIC(14, 3) NOT NULL, 
	quantity_picked NUMERIC(14, 3) NOT NULL, 
	quantity_fulfilled NUMERIC(14, 3) NOT NULL, 
	quantity_stock_reduced NUMERIC(14, 3) NOT NULL, 
	stock_reduced_at DATETIME, 
	ordered_qty NUMERIC(14, 3) NOT NULL, 
	ordered_uom VARCHAR(50), 
	allocated_qty NUMERIC(14, 3) NOT NULL, 
	picked_qty NUMERIC(14, 3) NOT NULL, 
	fulfilled_qty NUMERIC(14, 3) NOT NULL, 
	unit_cost NUMERIC(12, 2), 
	unit_price NUMERIC(12, 2), 
	local_invoice_unit_price NUMERIC(12, 2), 
	line_subtotal NUMERIC(12, 2), 
	line_total NUMERIC(12, 2), 
	line_tax NUMERIC(12, 2), 
	matched_status VARCHAR(80), 
	availability_status VARCHAR(80), 
	allocation_status VARCHAR(80), 
	pick_status VARCHAR(80), 
	allocation_exception_reason TEXT, 
	sellable_snapshot NUMERIC(14, 3) NOT NULL, 
	shortage_quantity NUMERIC(14, 3) NOT NULL, 
	sync_status VARCHAR(80), 
	sync_error TEXT, 
	unit_cost_total NUMERIC(12, 2), 
	total_price NUMERIC(12, 2), 
	brand VARCHAR(200), 
	status VARCHAR(80), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(order_id) REFERENCES orders (id), 
	FOREIGN KEY(inventory_item_id) REFERENCES inventory_items (id), 
	FOREIGN KEY(substituted_from_inventory_item_id) REFERENCES inventory_items (id)
);
CREATE TABLE order_notes (
	id INTEGER NOT NULL, 
	order_id INTEGER NOT NULL, 
	note TEXT NOT NULL, 
	note_type VARCHAR(40) NOT NULL, 
	created_by VARCHAR(320) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(order_id) REFERENCES orders (id) ON DELETE CASCADE
);
CREATE TABLE order_tag_assignments (
	order_id INTEGER NOT NULL, 
	tag_id INTEGER NOT NULL, 
	position INTEGER NOT NULL, 
	assigned_by VARCHAR(320) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (order_id, tag_id), 
	FOREIGN KEY(order_id) REFERENCES orders (id) ON DELETE CASCADE, 
	FOREIGN KEY(tag_id) REFERENCES order_tags (id) ON DELETE CASCADE
);
CREATE TABLE order_tags (
	id INTEGER NOT NULL, 
	name VARCHAR(80) NOT NULL, 
	normalized_name VARCHAR(80) NOT NULL, 
	color VARCHAR(7) NOT NULL, 
	created_by VARCHAR(320) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);
CREATE TABLE orders (
	id INTEGER NOT NULL, 
	woo_order_id INTEGER, 
	woo_order_number VARCHAR(120), 
	woo_status VARCHAR(80), 
	local_status VARCHAR(80), 
	currency VARCHAR(12), 
	customer_id INTEGER, 
	customer_first_name VARCHAR(120), 
	customer_last_name VARCHAR(120), 
	customer_phone VARCHAR(80), 
	billing_summary JSON, 
	shipping_summary JSON, 
	payment_method VARCHAR(120), 
	payment_method_title VARCHAR(240), 
	subtotal NUMERIC(12, 2), 
	discount_total NUMERIC(12, 2), 
	shipping_total NUMERIC(12, 2), 
	tax_total NUMERIC(12, 2), 
	total NUMERIC(12, 2), 
	date_created DATETIME, 
	date_modified DATETIME, 
	date_paid DATETIME, 
	date_completed DATETIME, 
	sync_status VARCHAR(80), 
	sync_error TEXT, 
	last_synced_at DATETIME, 
	order_number VARCHAR(120), 
	customer_name VARCHAR(240), 
	customer_email VARCHAR(240), 
	placed_on DATETIME, 
	completed_on DATETIME, 
	status VARCHAR(80), 
	allocation_status VARCHAR(80), 
	pick_status VARCHAR(80), 
	completion_status VARCHAR(80), 
	auto_allocation_status VARCHAR(80), 
	completed_without_picking BOOLEAN NOT NULL, 
	is_historical_snapshot BOOLEAN NOT NULL, 
	historical_source_present BOOLEAN NOT NULL, 
	completed_at DATETIME, 
	closed_at DATETIME, 
	picked_at DATETIME, 
	allocation_exception_reason TEXT, 
	workflow_notes TEXT, 
	shipping_address_1 VARCHAR(240), 
	shipping_address_2 VARCHAR(240), 
	shipping_address_3 VARCHAR(240), 
	shipping_city VARCHAR(120), 
	shipping_state VARCHAR(120), 
	shipping_country VARCHAR(120), 
	shipping_zip VARCHAR(40), 
	shipping_phone VARCHAR(80), 
	billing_address_1 VARCHAR(240), 
	billing_address_2 VARCHAR(240), 
	billing_address_3 VARCHAR(240), 
	billing_city VARCHAR(120), 
	billing_state VARCHAR(120), 
	billing_country VARCHAR(120), 
	billing_zip VARCHAR(40), 
	billing_phone VARCHAR(80), 
	company VARCHAR(240), 
	tracking_number VARCHAR(240), 
	raw_woo_payload JSON, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);
CREATE TABLE os_identities (
	subject VARCHAR(36) NOT NULL, 
	user_id INTEGER NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (subject), 
	UNIQUE (user_id), 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE TABLE pick_lines (
	id INTEGER NOT NULL, 
	pick_id INTEGER NOT NULL, 
	order_id INTEGER NOT NULL, 
	order_line_id INTEGER NOT NULL, 
	item_id INTEGER NOT NULL, 
	inventory_item_location_id INTEGER, 
	sku VARCHAR(120), 
	barcode VARCHAR(120), 
	description TEXT, 
	warehouse VARCHAR(120), 
	inventory_location VARCHAR(200), 
	quantity_ordered NUMERIC(14, 3) NOT NULL, 
	quantity_allocated NUMERIC(14, 3) NOT NULL, 
	quantity_previously_picked NUMERIC(14, 3) NOT NULL, 
	quantity_to_pick NUMERIC(14, 3) NOT NULL, 
	quantity_picked_after NUMERIC(14, 3) NOT NULL, 
	remaining_to_pick NUMERIC(14, 3) NOT NULL, 
	quantity_stock_reduced NUMERIC(14, 3) NOT NULL, 
	stock_movement_id INTEGER, 
	stock_reduced_at DATETIME, 
	idempotency_key VARCHAR(120), 
	status VARCHAR(40) NOT NULL, 
	notes TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(pick_id) REFERENCES picks (id), 
	FOREIGN KEY(order_id) REFERENCES orders (id), 
	FOREIGN KEY(order_line_id) REFERENCES order_items (id), 
	FOREIGN KEY(item_id) REFERENCES inventory_items (id), 
	FOREIGN KEY(inventory_item_location_id) REFERENCES inventory_item_locations (id), 
	FOREIGN KEY(stock_movement_id) REFERENCES stock_movements (id)
);
CREATE TABLE picks (
	id INTEGER NOT NULL, 
	pick_number VARCHAR(40) NOT NULL, 
	status VARCHAR(40) NOT NULL, 
	pick_type VARCHAR(40) NOT NULL, 
	order_id INTEGER, 
	woo_order_id INTEGER, 
	woo_order_number VARCHAR(120), 
	notes TEXT, 
	created_by VARCHAR(120), 
	posted_at DATETIME, 
	cancelled_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(order_id) REFERENCES orders (id)
);
CREATE TABLE receipt_items (
	id INTEGER NOT NULL, 
	receipt_id INTEGER NOT NULL, 
	inventory_item_id INTEGER, 
	inventory_location_id INTEGER, 
	inventory_item_location_id INTEGER, 
	line_status VARCHAR(40), 
	scan_input VARCHAR(500), 
	sku VARCHAR(120), 
	category VARCHAR(200), 
	description VARCHAR(500), 
	quantity NUMERIC(14, 3) NOT NULL, 
	uom VARCHAR(50), 
	quantity_base_uom NUMERIC(14, 3), 
	unit_cost NUMERIC(12, 2), 
	previous_unit_cost NUMERIC(12, 2), 
	unit_cost_total NUMERIC(12, 2), 
	sales_price NUMERIC(12, 2), 
	weight NUMERIC(12, 3), 
	brand VARCHAR(200), 
	client VARCHAR(120), 
	lot_number VARCHAR(120), 
	expiration_date DATE, 
	pkg_number VARCHAR(120), 
	item_number VARCHAR(120), 
	pallet_number VARCHAR(120), 
	warehouse VARCHAR(120), 
	inventory_location VARCHAR(200), 
	default_location VARCHAR(200), 
	quantity_received NUMERIC(14, 3), 
	received_date DATE, 
	po_or_receipt_number VARCHAR(120), 
	name VARCHAR(300), 
	notes TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(receipt_id) REFERENCES receipts (id), 
	FOREIGN KEY(inventory_item_id) REFERENCES inventory_items (id), 
	FOREIGN KEY(inventory_location_id) REFERENCES inventory_locations (id), 
	FOREIGN KEY(inventory_item_location_id) REFERENCES inventory_item_locations (id)
);
CREATE TABLE receipts (
	id INTEGER NOT NULL, 
	receipt_number VARCHAR(80) NOT NULL, 
	receipt_type VARCHAR(40), 
	status VARCHAR(40), 
	source VARCHAR(40), 
	client VARCHAR(120), 
	warehouse VARCHAR(120), 
	reference_number VARCHAR(120), 
	created_by VARCHAR(120), 
	received_by VARCHAR(120), 
	received_date DATE, 
	received_at DATETIME, 
	committed_at DATETIME, 
	cancelled_at DATETIME, 
	notes TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);
CREATE TABLE report_deliveries (
	id INTEGER NOT NULL, 
	report_run_id VARCHAR(36) NOT NULL, 
	channel VARCHAR(40) NOT NULL, 
	recipient VARCHAR(320), 
	status VARCHAR(40) NOT NULL, 
	external_url VARCHAR(1000), 
	error TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(report_run_id) REFERENCES report_runs (id)
);
CREATE TABLE report_jobs (
	id VARCHAR(36) NOT NULL, 
	report_key VARCHAR(80) NOT NULL, 
	request_key VARCHAR(64) NOT NULL, 
	filters JSON NOT NULL, 
	status VARCHAR(20) NOT NULL, 
	progress INTEGER NOT NULL, 
	attempts INTEGER NOT NULL, 
	generated_by VARCHAR(120), 
	run_id VARCHAR(36), 
	previous_run_id VARCHAR(36), 
	error TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	started_at DATETIME, 
	completed_at DATETIME, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(run_id) REFERENCES report_runs (id), 
	FOREIGN KEY(previous_run_id) REFERENCES report_runs (id)
);
CREATE TABLE report_runs (
	id VARCHAR(36) NOT NULL, 
	report_key VARCHAR(80) NOT NULL, 
	title VARCHAR(240) NOT NULL, 
	definition_version INTEGER NOT NULL, 
	timezone VARCHAR(80) NOT NULL, 
	filters JSON NOT NULL, 
	payload JSON NOT NULL, 
	row_count INTEGER NOT NULL, 
	data_hash VARCHAR(64) NOT NULL, 
	csv_artifact BLOB, 
	csv_artifact_hash VARCHAR(64), 
	pdf_artifact BLOB, 
	pdf_artifact_hash VARCHAR(64), 
	generated_by VARCHAR(120), 
	generated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);
CREATE TABLE route_stops (
	id INTEGER NOT NULL, 
	route_id INTEGER NOT NULL, 
	stop_sequence INTEGER, 
	order_id INTEGER NOT NULL, 
	woo_order_id INTEGER, 
	woo_order_number VARCHAR(120), 
	stop_number INTEGER, 
	customer_name VARCHAR(240), 
	customer_email VARCHAR(240), 
	customer_phone VARCHAR(80), 
	shipping_summary JSON, 
	delivery_notes TEXT, 
	local_status VARCHAR(80), 
	stop_status VARCHAR(40), 
	address_1 VARCHAR(240), 
	address_2 VARCHAR(240), 
	city VARCHAR(120), 
	state VARCHAR(120), 
	country VARCHAR(120), 
	zip VARCHAR(40), 
	phone VARCHAR(80), 
	latitude NUMERIC(10, 7), 
	longitude NUMERIC(10, 7), 
	geocode_status VARCHAR(40), 
	geocode_provider VARCHAR(80), 
	geocode_error TEXT, 
	optimized_sequence INTEGER, 
	internal_notes TEXT, 
	notes TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(route_id) REFERENCES routes (id), 
	FOREIGN KEY(order_id) REFERENCES orders (id)
);
CREATE TABLE routes (
	id INTEGER NOT NULL, 
	route_number VARCHAR(40), 
	status VARCHAR(80), 
	route_name VARCHAR(200), 
	route_date DATE, 
	driver_name VARCHAR(200), 
	vehicle_name VARCHAR(200), 
	notes TEXT, 
	start_address VARCHAR(500), 
	end_address VARCHAR(500), 
	total_stops INTEGER NOT NULL, 
	total_distance NUMERIC(12, 2), 
	estimated_duration INTEGER, 
	map_provider VARCHAR(80), 
	optimization_status VARCHAR(80), 
	estimated_duration_minutes INTEGER, 
	created_by VARCHAR(120), 
	finalized_at DATETIME, 
	cancelled_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);
CREATE TABLE scanner_events (
	id INTEGER NOT NULL, 
	scanner_session_id INTEGER, 
	session_type VARCHAR(60) NOT NULL, 
	scan_input VARCHAR(500) NOT NULL, 
	matched_entity_type VARCHAR(80), 
	matched_entity_id INTEGER, 
	result_status VARCHAR(40) NOT NULL, 
	message TEXT, 
	quantity NUMERIC(14, 3), 
	warehouse VARCHAR(120), 
	inventory_location VARCHAR(200), 
	created_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(scanner_session_id) REFERENCES scanner_sessions (id)
);
CREATE TABLE scanner_sessions (
	id INTEGER NOT NULL, 
	session_type VARCHAR(60) NOT NULL, 
	status VARCHAR(40) NOT NULL, 
	reference_type VARCHAR(80), 
	reference_id INTEGER, 
	created_by VARCHAR(120), 
	completed_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);
CREATE TABLE stock_adjustment_lines (
	id INTEGER NOT NULL, 
	adjustment_id INTEGER NOT NULL, 
	inventory_item_id INTEGER NOT NULL, 
	inventory_item_location_id INTEGER NOT NULL, 
	sku VARCHAR(120), 
	barcode VARCHAR(120), 
	description TEXT, 
	warehouse VARCHAR(120), 
	inventory_location VARCHAR(200), 
	old_quantity NUMERIC(14, 3) NOT NULL, 
	new_quantity NUMERIC(14, 3), 
	quantity_change NUMERIC(14, 3) NOT NULL, 
	unit_cost NUMERIC(12, 2), 
	notes TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(adjustment_id) REFERENCES stock_adjustments (id), 
	FOREIGN KEY(inventory_item_id) REFERENCES inventory_items (id), 
	FOREIGN KEY(inventory_item_location_id) REFERENCES inventory_item_locations (id)
);
CREATE TABLE stock_adjustments (
	id INTEGER NOT NULL, 
	adjustment_number VARCHAR(80) NOT NULL, 
	status VARCHAR(40) NOT NULL, 
	adjustment_type VARCHAR(40) NOT NULL, 
	reason VARCHAR(500) NOT NULL, 
	notes TEXT, 
	created_by VARCHAR(120), 
	committed_at DATETIME, 
	cancelled_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);
CREATE TABLE stock_movements (
	id INTEGER NOT NULL, 
	inventory_item_id INTEGER NOT NULL, 
	inventory_location_id INTEGER, 
	inventory_item_location_id INTEGER, 
	from_inventory_location_id INTEGER, 
	to_inventory_location_id INTEGER, 
	sku VARCHAR(120), 
	barcode VARCHAR(120), 
	movement_type VARCHAR(32) NOT NULL, 
	quantity_change NUMERIC(14, 3) NOT NULL, 
	old_stock NUMERIC(14, 3), 
	new_stock NUMERIC(14, 3), 
	warehouse VARCHAR(120), 
	inventory_location VARCHAR(200), 
	from_warehouse VARCHAR(120), 
	from_inventory_location VARCHAR(200), 
	to_warehouse VARCHAR(120), 
	to_inventory_location VARCHAR(200), 
	old_location_stock NUMERIC(14, 3), 
	new_location_stock NUMERIC(14, 3), 
	old_item_stock NUMERIC(14, 3), 
	new_item_stock NUMERIC(14, 3), 
	movement_group_id VARCHAR(80), 
	movement_source VARCHAR(80), 
	reference_number VARCHAR(120), 
	unit_cost NUMERIC(12, 2), 
	reason VARCHAR(500), 
	notes VARCHAR(500), 
	reference_type VARCHAR(80), 
	reference_id INTEGER, 
	created_by VARCHAR(120), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(inventory_item_id) REFERENCES inventory_items (id), 
	FOREIGN KEY(inventory_location_id) REFERENCES inventory_locations (id), 
	FOREIGN KEY(inventory_item_location_id) REFERENCES inventory_item_locations (id), 
	FOREIGN KEY(from_inventory_location_id) REFERENCES inventory_item_locations (id), 
	FOREIGN KEY(to_inventory_location_id) REFERENCES inventory_item_locations (id)
);
CREATE TABLE stock_mutation_requests (
	id INTEGER NOT NULL, 
	operation VARCHAR(40) NOT NULL, 
	idempotency_key VARCHAR(120) NOT NULL, 
	request_hash VARCHAR(64) NOT NULL, 
	status VARCHAR(20) NOT NULL, 
	response_payload JSON, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_stock_mutation_request_operation_key UNIQUE (operation, idempotency_key)
);
CREATE TABLE ui_saved_views (
	id INTEGER NOT NULL, 
	view_key VARCHAR(120) NOT NULL, 
	name VARCHAR(160) NOT NULL, 
	page VARCHAR(80) NOT NULL, 
	filters_json TEXT, 
	columns_json TEXT, 
	sort_json TEXT, 
	is_default BOOLEAN NOT NULL, 
	created_by VARCHAR(120), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);
CREATE TABLE user_sessions (
	id INTEGER NOT NULL, 
	user_id INTEGER NOT NULL, 
	token_hash VARCHAR(64) NOT NULL, 
	expires_at DATETIME NOT NULL, 
	revoked_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE TABLE users (
	id INTEGER NOT NULL, 
	email VARCHAR(320) NOT NULL, 
	display_name VARCHAR(160) NOT NULL, 
	password_hash VARCHAR(255) NOT NULL, 
	active BOOLEAN NOT NULL, 
	failed_login_count INTEGER NOT NULL, 
	locked_until DATETIME, 
	last_login_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);
CREATE TABLE woo_item_mappings (
	id INTEGER NOT NULL, 
	item_id INTEGER NOT NULL, 
	woo_product_id INTEGER NOT NULL, 
	woo_variation_id INTEGER, 
	woo_sku VARCHAR(120), 
	woo_name VARCHAR(500), 
	mapping_source VARCHAR(40) NOT NULL, 
	confidence NUMERIC(5, 2), 
	active BOOLEAN NOT NULL, 
	note TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_woo_item_mappings_item_remote_active UNIQUE (item_id, woo_product_id, woo_variation_id, active), 
	FOREIGN KEY(item_id) REFERENCES inventory_items (id)
);
CREATE TABLE "woo_stock_sync_jobs" (
	id INTEGER NOT NULL, 
	idempotency_key VARCHAR(120) NOT NULL, 
	store_identity VARCHAR(320) NOT NULL, 
	environment VARCHAR(40) NOT NULL, 
	allowed_host VARCHAR(255), 
	status VARCHAR(40) NOT NULL, 
	force BOOLEAN NOT NULL, 
	requested_by VARCHAR(120), 
	target_item_ids JSON, 
	chunk_size INTEGER NOT NULL, 
	total_items INTEGER NOT NULL, 
	processed_items INTEGER NOT NULL, 
	sent_count INTEGER NOT NULL, 
	dry_run_count INTEGER NOT NULL, 
	failed_count INTEGER NOT NULL, 
	skipped_unmapped_count INTEGER NOT NULL, 
	unchanged_count INTEGER NOT NULL, 
	last_item_id INTEGER NOT NULL, 
	retry_item_ids JSON, 
	terminal_failed_item_ids JSON, 
	retry_attempt INTEGER NOT NULL, 
	errors JSON, 
	last_error TEXT, 
	started_at DATETIME, 
	completed_at DATETIME, 
	created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
	updated_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_woo_stock_sync_jobs_store_idempotency UNIQUE (store_identity, idempotency_key)
);
CREATE TABLE "woo_writeback_queue" (
	id INTEGER NOT NULL, 
	operation_type VARCHAR(80) NOT NULL, 
	entity_type VARCHAR(80) NOT NULL, 
	entity_id INTEGER NOT NULL, 
	woo_entity_id INTEGER, 
	woo_product_id INTEGER, 
	woo_variation_id INTEGER, 
	woo_order_id INTEGER, 
	idempotency_key VARCHAR(120), 
	store_identity VARCHAR(320) NOT NULL, 
	payload_json JSON NOT NULL, 
	status VARCHAR(40) NOT NULL, 
	environment VARCHAR(40) NOT NULL, 
	dry_run BOOLEAN NOT NULL, 
	allowed_host VARCHAR(255), 
	preview_json JSON NOT NULL, 
	response_json JSON, 
	error_message TEXT, 
	requested_by VARCHAR(120), 
	approved_by VARCHAR(120), 
	created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
	approved_at DATETIME, 
	sent_at DATETIME, 
	updated_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_woo_writeback_store_operation_idempotency UNIQUE (store_identity, operation_type, idempotency_key)
);
CREATE TABLE woocommerce_access_mode_changes (
	id INTEGER NOT NULL, 
	access_mode VARCHAR(20) NOT NULL, 
	changed_by VARCHAR(120) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT ck_woo_access_mode_value CHECK (access_mode in ('read_only', 'read_write'))
);
CREATE TABLE woocommerce_configuration (
	id INTEGER NOT NULL, 
	base_url VARCHAR(500) NOT NULL, 
	allowed_host VARCHAR(255) NOT NULL, 
	consumer_key_ciphertext TEXT NOT NULL, 
	consumer_secret_ciphertext TEXT NOT NULL, 
	updated_by VARCHAR(120) NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT ck_woo_configuration_singleton CHECK (id = 1)
);
CREATE TABLE woocommerce_order_events (
	id INTEGER NOT NULL, 
	webhook_delivery_id INTEGER NOT NULL, 
	local_order_id INTEGER NOT NULL, 
	woo_order_id INTEGER NOT NULL, 
	event_type VARCHAR(80) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	UNIQUE (webhook_delivery_id), 
	FOREIGN KEY(webhook_delivery_id) REFERENCES woocommerce_webhook_deliveries (id), 
	FOREIGN KEY(local_order_id) REFERENCES orders (id)
);
CREATE TABLE "woocommerce_sync_errors" (
	id INTEGER NOT NULL, 
	sync_run_id INTEGER NOT NULL, 
	remote_order_id INTEGER, 
	remote_line_item_id INTEGER, 
	remote_product_id INTEGER, 
	remote_variation_id INTEGER, 
	sku VARCHAR(120), 
	barcode VARCHAR(120), 
	error_message TEXT, 
	fingerprint VARCHAR(64) NOT NULL, 
	raw_payload JSON, 
	created_at DATETIME DEFAULT (CURRENT_TIMESTAMP) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_woocommerce_sync_errors_run_fingerprint UNIQUE (sync_run_id, fingerprint), 
	FOREIGN KEY(sync_run_id) REFERENCES woocommerce_sync_runs (id)
);
CREATE TABLE woocommerce_sync_runs (
	id INTEGER NOT NULL, 
	sync_type VARCHAR(80) NOT NULL, 
	status VARCHAR(80) NOT NULL, 
	started_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	completed_at DATETIME, 
	created_by VARCHAR(120), 
	total_remote_records INTEGER NOT NULL, 
	created_count INTEGER NOT NULL, 
	updated_count INTEGER NOT NULL, 
	matched_count INTEGER NOT NULL, 
	skipped_count INTEGER NOT NULL, 
	conflict_count INTEGER NOT NULL, 
	error_count INTEGER NOT NULL, 
	notes TEXT, 
	progress JSON, 
	PRIMARY KEY (id)
);
CREATE TABLE woocommerce_webhook_deliveries (
	id INTEGER NOT NULL, 
	delivery_id VARCHAR(191) NOT NULL, 
	webhook_id VARCHAR(80) NOT NULL, 
	payload_sha256 VARCHAR(64) NOT NULL, 
	topic VARCHAR(120) NOT NULL, 
	resource VARCHAR(80), 
	event VARCHAR(80), 
	source_host VARCHAR(255), 
	woo_order_id INTEGER, 
	local_order_id INTEGER, 
	sync_run_id INTEGER, 
	processing_status VARCHAR(40) NOT NULL, 
	created_order BOOLEAN NOT NULL, 
	attempt_count INTEGER NOT NULL, 
	error_message TEXT, 
	received_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	processed_at DATETIME, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_woo_webhook_delivery_identity UNIQUE (webhook_id, delivery_id, payload_sha256), 
	FOREIGN KEY(local_order_id) REFERENCES orders (id), 
	FOREIGN KEY(sync_run_id) REFERENCES woocommerce_sync_runs (id)
);
CREATE INDEX ix_users_active ON users (active);
CREATE UNIQUE INDEX ix_users_email ON users (email);
CREATE UNIQUE INDEX ix_auth_throttles_throttle_key ON auth_throttles (throttle_key);
CREATE INDEX ix_cycle_counts_inventory_location ON cycle_counts (inventory_location);
CREATE INDEX ix_cycle_counts_status ON cycle_counts (status);
CREATE UNIQUE INDEX ix_cycle_counts_count_number ON cycle_counts (count_number);
CREATE INDEX ix_cycle_counts_created_by ON cycle_counts (created_by);
CREATE INDEX ix_cycle_counts_warehouse ON cycle_counts (warehouse);
CREATE INDEX ix_cycle_counts_count_type ON cycle_counts (count_type);
CREATE INDEX ix_cycle_counts_posted_at ON cycle_counts (posted_at);
CREATE INDEX ix_import_jobs_outcome ON import_jobs (outcome);
CREATE INDEX ix_import_jobs_preview_id ON import_jobs (preview_id);
CREATE UNIQUE INDEX uq_import_jobs_opening_file ON import_jobs (import_type, file_sha256) WHERE import_type = 'items_enrichment_opening_stock' AND file_sha256 IS NOT NULL;
CREATE INDEX ix_import_jobs_status ON import_jobs (status);
CREATE INDEX ix_import_jobs_created_by ON import_jobs (created_by);
CREATE INDEX ix_import_jobs_import_type ON import_jobs (import_type);
CREATE INDEX ix_import_jobs_file_sha256 ON import_jobs (file_sha256);
CREATE INDEX ix_import_jobs_created_at ON import_jobs (created_at);
CREATE UNIQUE INDEX ix_import_jobs_idempotency_key ON import_jobs (idempotency_key);
CREATE INDEX ix_import_mapping_profiles_created_by ON import_mapping_profiles (created_by);
CREATE INDEX ix_import_mapping_profiles_outcome ON import_mapping_profiles (outcome);
CREATE INDEX ix_import_mapping_profiles_source_signature ON import_mapping_profiles (source_signature);
CREATE INDEX ix_inventory_locations_warehouse ON inventory_locations (warehouse);
CREATE INDEX ix_inventory_locations_zone ON inventory_locations (zone);
CREATE INDEX ix_inventory_locations_active ON inventory_locations (active);
CREATE INDEX ix_inventory_locations_client ON inventory_locations (client);
CREATE INDEX ix_inventory_transfers_created_by ON inventory_transfers (created_by);
CREATE INDEX ix_inventory_transfers_to_warehouse ON inventory_transfers (to_warehouse);
CREATE INDEX ix_inventory_transfers_from_warehouse ON inventory_transfers (from_warehouse);
CREATE INDEX ix_inventory_transfers_to_inventory_location ON inventory_transfers (to_inventory_location);
CREATE INDEX ix_inventory_transfers_committed_at ON inventory_transfers (committed_at);
CREATE INDEX ix_inventory_transfers_from_inventory_location ON inventory_transfers (from_inventory_location);
CREATE UNIQUE INDEX ix_inventory_transfers_transfer_number ON inventory_transfers (transfer_number);
CREATE INDEX ix_inventory_transfers_status ON inventory_transfers (status);
CREATE INDEX ix_inventory_transfers_cancelled_at ON inventory_transfers (cancelled_at);
CREATE INDEX ix_stock_adjustments_status ON stock_adjustments (status);
CREATE INDEX ix_stock_adjustments_created_by ON stock_adjustments (created_by);
CREATE INDEX ix_stock_adjustments_adjustment_type ON stock_adjustments (adjustment_type);
CREATE INDEX ix_stock_adjustments_committed_at ON stock_adjustments (committed_at);
CREATE UNIQUE INDEX ix_stock_adjustments_adjustment_number ON stock_adjustments (adjustment_number);
CREATE INDEX ix_stock_adjustments_cancelled_at ON stock_adjustments (cancelled_at);
CREATE INDEX ix_orders_historical_source_present ON orders (historical_source_present);
CREATE INDEX ix_orders_completed_at ON orders (completed_at);
CREATE INDEX ix_orders_sync_status ON orders (sync_status);
CREATE INDEX ix_orders_closed_at ON orders (closed_at);
CREATE INDEX ix_orders_last_synced_at ON orders (last_synced_at);
CREATE INDEX ix_orders_picked_at ON orders (picked_at);
CREATE INDEX ix_orders_order_number ON orders (order_number);
CREATE INDEX ix_orders_local_status ON orders (local_status);
CREATE INDEX ix_orders_customer_id ON orders (customer_id);
CREATE INDEX ix_orders_placed_on ON orders (placed_on);
CREATE INDEX ix_orders_woo_order_number ON orders (woo_order_number);
CREATE INDEX ix_orders_status ON orders (status);
CREATE INDEX ix_orders_allocation_status ON orders (allocation_status);
CREATE INDEX ix_orders_pick_status ON orders (pick_status);
CREATE UNIQUE INDEX ix_orders_woo_order_id ON orders (woo_order_id);
CREATE INDEX ix_orders_completion_status ON orders (completion_status);
CREATE INDEX ix_orders_auto_allocation_status ON orders (auto_allocation_status);
CREATE INDEX ix_orders_completed_without_picking ON orders (completed_without_picking);
CREATE INDEX ix_orders_woo_status ON orders (woo_status);
CREATE INDEX ix_orders_date_created ON orders (date_created);
CREATE INDEX ix_orders_is_historical_snapshot ON orders (is_historical_snapshot);
CREATE INDEX ix_orders_date_modified ON orders (date_modified);
CREATE INDEX ix_order_tags_created_by ON order_tags (created_by);
CREATE UNIQUE INDEX ix_order_tags_normalized_name ON order_tags (normalized_name);
CREATE INDEX ix_metric_cache_namespace_version ON metric_cache (namespace, source_version);
CREATE INDEX ix_receipts_cancelled_at ON receipts (cancelled_at);
CREATE UNIQUE INDEX ix_receipts_receipt_number ON receipts (receipt_number);
CREATE INDEX ix_receipts_client ON receipts (client);
CREATE INDEX ix_receipts_received_date ON receipts (received_date);
CREATE INDEX ix_receipts_status ON receipts (status);
CREATE INDEX ix_receipts_received_at ON receipts (received_at);
CREATE INDEX ix_receipts_created_by ON receipts (created_by);
CREATE INDEX ix_receipts_receipt_type ON receipts (receipt_type);
CREATE INDEX ix_receipts_warehouse ON receipts (warehouse);
CREATE INDEX ix_receipts_committed_at ON receipts (committed_at);
CREATE INDEX ix_receipts_source ON receipts (source);
CREATE INDEX ix_receipts_reference_number ON receipts (reference_number);
CREATE INDEX ix_google_reports_configuration_updated_by ON google_reports_configuration (updated_by);
CREATE INDEX ix_google_reports_configuration_updated_at ON google_reports_configuration (updated_at);
CREATE INDEX ix_report_runs_data_hash ON report_runs (data_hash);
CREATE INDEX ix_report_runs_generated_at ON report_runs (generated_at);
CREATE INDEX ix_report_runs_report_key ON report_runs (report_key);
CREATE INDEX ix_routes_status ON routes (status);
CREATE INDEX ix_routes_optimization_status ON routes (optimization_status);
CREATE INDEX ix_routes_vehicle_name ON routes (vehicle_name);
CREATE UNIQUE INDEX ix_routes_route_number ON routes (route_number);
CREATE INDEX ix_routes_created_by ON routes (created_by);
CREATE INDEX ix_routes_finalized_at ON routes (finalized_at);
CREATE INDEX ix_routes_route_date ON routes (route_date);
CREATE INDEX ix_routes_driver_name ON routes (driver_name);
CREATE INDEX ix_routes_cancelled_at ON routes (cancelled_at);
CREATE INDEX ix_scanner_sessions_reference_id ON scanner_sessions (reference_id);
CREATE INDEX ix_scanner_sessions_status ON scanner_sessions (status);
CREATE INDEX ix_scanner_sessions_reference_type ON scanner_sessions (reference_type);
CREATE INDEX ix_scanner_sessions_created_by ON scanner_sessions (created_by);
CREATE INDEX ix_scanner_sessions_completed_at ON scanner_sessions (completed_at);
CREATE INDEX ix_scanner_sessions_session_type ON scanner_sessions (session_type);
CREATE INDEX ix_stock_mutation_requests_status ON stock_mutation_requests (status);
CREATE INDEX ix_stock_mutation_requests_operation ON stock_mutation_requests (operation);
CREATE INDEX ix_ui_saved_views_view_key ON ui_saved_views (view_key);
CREATE INDEX ix_ui_saved_views_page ON ui_saved_views (page);
CREATE INDEX ix_ui_saved_views_created_by ON ui_saved_views (created_by);
CREATE INDEX ix_ui_saved_views_is_default ON ui_saved_views (is_default);
CREATE INDEX ix_woocommerce_access_mode_changes_created_at ON woocommerce_access_mode_changes (created_at);
CREATE INDEX ix_woocommerce_access_mode_changes_access_mode ON woocommerce_access_mode_changes (access_mode);
CREATE INDEX ix_woocommerce_access_mode_changes_changed_by ON woocommerce_access_mode_changes (changed_by);
CREATE INDEX ix_woocommerce_configuration_updated_by ON woocommerce_configuration (updated_by);
CREATE INDEX ix_woocommerce_configuration_updated_at ON woocommerce_configuration (updated_at);
CREATE INDEX ix_woocommerce_sync_runs_status ON woocommerce_sync_runs (status);
CREATE INDEX ix_woocommerce_sync_runs_started_at ON woocommerce_sync_runs (started_at);
CREATE INDEX ix_woocommerce_sync_runs_completed_at ON woocommerce_sync_runs (completed_at);
CREATE INDEX ix_woocommerce_sync_runs_sync_type ON woocommerce_sync_runs (sync_type);
CREATE INDEX ix_woocommerce_sync_runs_created_by ON woocommerce_sync_runs (created_by);
CREATE INDEX ix_allocations_woo_order_id ON allocations (woo_order_id);
CREATE INDEX ix_allocations_order_id ON allocations (order_id);
CREATE UNIQUE INDEX ix_allocations_allocation_number ON allocations (allocation_number);
CREATE INDEX ix_allocations_posted_at ON allocations (posted_at);
CREATE INDEX ix_allocations_created_by ON allocations (created_by);
CREATE INDEX ix_allocations_cancelled_at ON allocations (cancelled_at);
CREATE INDEX ix_allocations_auto_allocated ON allocations (auto_allocated);
CREATE INDEX ix_allocations_status ON allocations (status);
CREATE INDEX ix_allocations_allocation_source ON allocations (allocation_source);
CREATE INDEX ix_allocations_allocation_type ON allocations (allocation_type);
CREATE INDEX ix_allocations_woo_order_number ON allocations (woo_order_number);
CREATE INDEX ix_user_sessions_user_id ON user_sessions (user_id);
CREATE INDEX ix_user_sessions_expires_at ON user_sessions (expires_at);
CREATE UNIQUE INDEX ix_user_sessions_token_hash ON user_sessions (token_hash);
CREATE INDEX ix_user_sessions_revoked_at ON user_sessions (revoked_at);
CREATE INDEX ix_fulfillments_woo_order_number ON fulfillments (woo_order_number);
CREATE INDEX ix_fulfillments_cancelled_at ON fulfillments (cancelled_at);
CREATE INDEX ix_fulfillments_fulfillment_type ON fulfillments (fulfillment_type);
CREATE INDEX ix_fulfillments_created_by ON fulfillments (created_by);
CREATE INDEX ix_fulfillments_order_id ON fulfillments (order_id);
CREATE INDEX ix_fulfillments_posted_at ON fulfillments (posted_at);
CREATE INDEX ix_fulfillments_woo_order_id ON fulfillments (woo_order_id);
CREATE INDEX ix_fulfillments_status ON fulfillments (status);
CREATE UNIQUE INDEX ix_fulfillments_fulfillment_number ON fulfillments (fulfillment_number);
CREATE INDEX ix_import_errors_error_code ON import_errors (error_code);
CREATE INDEX ix_import_errors_field_name ON import_errors (field_name);
CREATE INDEX ix_import_errors_import_job_id ON import_errors (import_job_id);
CREATE INDEX ix_import_errors_barcode ON import_errors (barcode);
CREATE INDEX ix_import_errors_row_number ON import_errors (row_number);
CREATE INDEX ix_import_errors_sku ON import_errors (sku);
CREATE UNIQUE INDEX ix_import_previews_commit_idempotency_key ON import_previews (commit_idempotency_key);
CREATE INDEX ix_import_previews_expires_at ON import_previews (expires_at);
CREATE INDEX ix_import_previews_outcome ON import_previews (outcome);
CREATE INDEX ix_import_previews_file_sha256 ON import_previews (file_sha256);
CREATE INDEX ix_import_previews_status ON import_previews (status);
CREATE INDEX ix_import_previews_created_by ON import_previews (created_by);
CREATE INDEX ix_import_previews_created_at ON import_previews (created_at);
CREATE INDEX ix_import_previews_import_job_id ON import_previews (import_job_id);
CREATE INDEX ix_item_import_changes_import_job_id ON item_import_changes (import_job_id);
CREATE INDEX ix_item_import_changes_preview_id ON item_import_changes (preview_id);
CREATE INDEX ix_item_import_changes_sku ON item_import_changes (sku);
CREATE INDEX ix_item_import_changes_created_by ON item_import_changes (created_by);
CREATE INDEX ix_item_import_changes_outcome ON item_import_changes (outcome);
CREATE INDEX ix_item_import_changes_mapping_profile_id ON item_import_changes (mapping_profile_id);
CREATE INDEX ix_item_import_changes_created_at ON item_import_changes (created_at);
CREATE INDEX ix_item_import_changes_item_id ON item_import_changes (item_id);
CREATE INDEX ix_item_import_changes_field_name ON item_import_changes (field_name);
CREATE INDEX ix_item_notes_note_type ON item_notes (note_type);
CREATE INDEX ix_item_notes_inventory_item_id ON item_notes (inventory_item_id);
CREATE INDEX ix_item_notes_created_by ON item_notes (created_by);
CREATE INDEX ix_inventory_item_locations_inventory_location ON inventory_item_locations (inventory_location);
CREATE INDEX ix_inventory_item_locations_under_par ON inventory_item_locations (under_par);
CREATE INDEX ix_inventory_item_locations_is_default_location ON inventory_item_locations (is_default_location);
CREATE INDEX ix_inventory_item_locations_client ON inventory_item_locations (client);
CREATE INDEX ix_inventory_item_locations_active ON inventory_item_locations (active);
CREATE INDEX ix_inventory_item_locations_location_id ON inventory_item_locations (location_id);
CREATE INDEX ix_inventory_item_locations_warehouse ON inventory_item_locations (warehouse);
CREATE INDEX ix_inventory_item_locations_inventory_item_id ON inventory_item_locations (inventory_item_id);
CREATE INDEX ix_inventory_item_locations_item_warehouse_location ON inventory_item_locations (inventory_item_id, warehouse, inventory_location);
CREATE INDEX ix_inventory_item_locations_location_code ON inventory_item_locations (location_code);
CREATE INDEX ix_inventory_audit_events_created_at ON inventory_audit_events (created_at);
CREATE INDEX ix_inventory_audit_events_inventory_location ON inventory_audit_events (inventory_location);
CREATE INDEX ix_inventory_audit_events_reference_number ON inventory_audit_events (reference_number);
CREATE INDEX ix_inventory_audit_events_barcode ON inventory_audit_events (barcode);
CREATE INDEX ix_inventory_audit_events_reference_type ON inventory_audit_events (reference_type);
CREATE INDEX ix_inventory_audit_events_item_id ON inventory_audit_events (item_id);
CREATE INDEX ix_inventory_audit_events_created_by ON inventory_audit_events (created_by);
CREATE INDEX ix_inventory_audit_events_warehouse ON inventory_audit_events (warehouse);
CREATE INDEX ix_inventory_audit_events_reference_id ON inventory_audit_events (reference_id);
CREATE INDEX ix_inventory_audit_events_sku ON inventory_audit_events (sku);
CREATE INDEX ix_inventory_audit_events_event_type ON inventory_audit_events (event_type);
CREATE INDEX ix_order_items_status ON order_items (status);
CREATE INDEX ix_order_items_woo_variation_id ON order_items (woo_variation_id);
CREATE INDEX ix_order_items_woo_order_item_id ON order_items (woo_order_item_id);
CREATE INDEX ix_order_items_sku ON order_items (sku);
CREATE INDEX ix_order_items_sync_status ON order_items (sync_status);
CREATE INDEX ix_order_items_barcode ON order_items (barcode);
CREATE INDEX ix_order_items_stock_reduced_at ON order_items (stock_reduced_at);
CREATE INDEX ix_order_items_allocation_status ON order_items (allocation_status);
CREATE INDEX ix_order_items_inventory_item_id ON order_items (inventory_item_id);
CREATE INDEX ix_order_items_woo_product_id ON order_items (woo_product_id);
CREATE INDEX ix_order_items_matched_status ON order_items (matched_status);
CREATE INDEX ix_order_items_pick_status ON order_items (pick_status);
CREATE INDEX ix_order_items_substituted_from_inventory_item_id ON order_items (substituted_from_inventory_item_id);
CREATE INDEX ix_order_items_order_id ON order_items (order_id);
CREATE INDEX ix_order_items_availability_status ON order_items (availability_status);
CREATE INDEX ix_order_notes_created_at ON order_notes (created_at);
CREATE INDEX ix_order_notes_order_id ON order_notes (order_id);
CREATE INDEX ix_order_notes_created_by ON order_notes (created_by);
CREATE INDEX ix_order_notes_note_type ON order_notes (note_type);
CREATE INDEX ix_order_tag_assignments_order_position ON order_tag_assignments (order_id, position);
CREATE INDEX ix_order_tag_assignments_tag_id ON order_tag_assignments (tag_id);
CREATE INDEX ix_picks_created_by ON picks (created_by);
CREATE INDEX ix_picks_woo_order_id ON picks (woo_order_id);
CREATE INDEX ix_picks_pick_type ON picks (pick_type);
CREATE INDEX ix_picks_posted_at ON picks (posted_at);
CREATE INDEX ix_picks_woo_order_number ON picks (woo_order_number);
CREATE INDEX ix_picks_status ON picks (status);
CREATE INDEX ix_picks_order_id ON picks (order_id);
CREATE INDEX ix_picks_cancelled_at ON picks (cancelled_at);
CREATE UNIQUE INDEX ix_picks_pick_number ON picks (pick_number);
CREATE INDEX ix_report_jobs_request_key ON report_jobs (request_key);
CREATE INDEX ix_report_jobs_updated_at ON report_jobs (updated_at);
CREATE INDEX ix_report_jobs_previous_run_id ON report_jobs (previous_run_id);
CREATE INDEX ix_report_jobs_run_id ON report_jobs (run_id);
CREATE INDEX ix_report_jobs_status ON report_jobs (status);
CREATE UNIQUE INDEX uq_report_jobs_active_request ON report_jobs (request_key) WHERE status IN ('queued', 'running');
CREATE INDEX ix_report_jobs_created_at ON report_jobs (created_at);
CREATE INDEX ix_report_jobs_report_key ON report_jobs (report_key);
CREATE INDEX ix_report_deliveries_channel ON report_deliveries (channel);
CREATE INDEX ix_report_deliveries_report_run_id ON report_deliveries (report_run_id);
CREATE INDEX ix_report_deliveries_created_at ON report_deliveries (created_at);
CREATE INDEX ix_report_deliveries_recipient ON report_deliveries (recipient);
CREATE INDEX ix_report_deliveries_status ON report_deliveries (status);
CREATE INDEX ix_route_stops_stop_status ON route_stops (stop_status);
CREATE INDEX ix_route_stops_stop_number ON route_stops (stop_number);
CREATE INDEX ix_route_stops_geocode_status ON route_stops (geocode_status);
CREATE INDEX ix_route_stops_woo_order_number ON route_stops (woo_order_number);
CREATE INDEX ix_route_stops_route_id ON route_stops (route_id);
CREATE INDEX ix_route_stops_optimized_sequence ON route_stops (optimized_sequence);
CREATE INDEX ix_route_stops_stop_sequence ON route_stops (stop_sequence);
CREATE INDEX ix_route_stops_local_status ON route_stops (local_status);
CREATE INDEX ix_route_stops_woo_order_id ON route_stops (woo_order_id);
CREATE INDEX ix_route_stops_customer_email ON route_stops (customer_email);
CREATE INDEX ix_route_stops_order_id ON route_stops (order_id);
CREATE INDEX ix_scanner_events_session_type ON scanner_events (session_type);
CREATE INDEX ix_scanner_events_matched_entity_id ON scanner_events (matched_entity_id);
CREATE INDEX ix_scanner_events_warehouse ON scanner_events (warehouse);
CREATE INDEX ix_scanner_events_inventory_location ON scanner_events (inventory_location);
CREATE INDEX ix_scanner_events_scan_input ON scanner_events (scan_input);
CREATE INDEX ix_scanner_events_scanner_session_id ON scanner_events (scanner_session_id);
CREATE INDEX ix_scanner_events_result_status ON scanner_events (result_status);
CREATE INDEX ix_scanner_events_matched_entity_type ON scanner_events (matched_entity_type);
CREATE INDEX ix_woo_item_mappings_mapping_source ON woo_item_mappings (mapping_source);
CREATE INDEX ix_woo_item_mappings_woo_variation_id ON woo_item_mappings (woo_variation_id);
CREATE INDEX ix_woo_item_mappings_updated_at ON woo_item_mappings (updated_at);
CREATE INDEX ix_woo_item_mappings_woo_sku ON woo_item_mappings (woo_sku);
CREATE INDEX ix_woo_item_mappings_active ON woo_item_mappings (active);
CREATE INDEX ix_woo_item_mappings_woo_product_id ON woo_item_mappings (woo_product_id);
CREATE INDEX ix_woo_item_mappings_created_at ON woo_item_mappings (created_at);
CREATE INDEX ix_woo_item_mappings_item_id ON woo_item_mappings (item_id);
CREATE INDEX ix_woocommerce_webhook_deliveries_sync_run_id ON woocommerce_webhook_deliveries (sync_run_id);
CREATE INDEX ix_woocommerce_webhook_deliveries_woo_order_id ON woocommerce_webhook_deliveries (woo_order_id);
CREATE INDEX ix_woocommerce_webhook_deliveries_payload_sha256 ON woocommerce_webhook_deliveries (payload_sha256);
CREATE INDEX ix_woocommerce_webhook_deliveries_event ON woocommerce_webhook_deliveries (event);
CREATE INDEX ix_woocommerce_webhook_deliveries_updated_at ON woocommerce_webhook_deliveries (updated_at);
CREATE INDEX ix_woocommerce_webhook_deliveries_topic ON woocommerce_webhook_deliveries (topic);
CREATE INDEX ix_woocommerce_webhook_deliveries_local_order_id ON woocommerce_webhook_deliveries (local_order_id);
CREATE INDEX ix_woocommerce_webhook_deliveries_received_at ON woocommerce_webhook_deliveries (received_at);
CREATE INDEX ix_woocommerce_webhook_deliveries_source_host ON woocommerce_webhook_deliveries (source_host);
CREATE INDEX ix_woocommerce_webhook_deliveries_webhook_id ON woocommerce_webhook_deliveries (webhook_id);
CREATE INDEX ix_woocommerce_webhook_deliveries_processing_status ON woocommerce_webhook_deliveries (processing_status);
CREATE INDEX ix_woocommerce_webhook_deliveries_resource ON woocommerce_webhook_deliveries (resource);
CREATE INDEX ix_woocommerce_webhook_deliveries_created_order ON woocommerce_webhook_deliveries (created_order);
CREATE INDEX ix_woocommerce_webhook_deliveries_processed_at ON woocommerce_webhook_deliveries (processed_at);
CREATE INDEX ix_woocommerce_webhook_deliveries_delivery_id ON woocommerce_webhook_deliveries (delivery_id);
CREATE INDEX ix_allocation_lines_inventory_item_location_id ON allocation_lines (inventory_item_location_id);
CREATE INDEX ix_allocation_lines_auto_allocated ON allocation_lines (auto_allocated);
CREATE INDEX ix_allocation_lines_warehouse ON allocation_lines (warehouse);
CREATE INDEX ix_allocation_lines_order_id ON allocation_lines (order_id);
CREATE INDEX ix_allocation_lines_inventory_location ON allocation_lines (inventory_location);
CREATE INDEX ix_allocation_lines_item_id ON allocation_lines (item_id);
CREATE INDEX ix_allocation_lines_sku ON allocation_lines (sku);
CREATE INDEX ix_allocation_lines_allocation_source ON allocation_lines (allocation_source);
CREATE INDEX ix_allocation_lines_barcode ON allocation_lines (barcode);
CREATE INDEX ix_allocation_lines_status ON allocation_lines (status);
CREATE INDEX ix_allocation_lines_allocation_id ON allocation_lines (allocation_id);
CREATE INDEX ix_allocation_lines_order_line_id ON allocation_lines (order_line_id);
CREATE INDEX ix_cycle_count_lines_cycle_count_id ON cycle_count_lines (cycle_count_id);
CREATE INDEX ix_cycle_count_lines_barcode ON cycle_count_lines (barcode);
CREATE INDEX ix_cycle_count_lines_item_id ON cycle_count_lines (item_id);
CREATE INDEX ix_cycle_count_lines_sku ON cycle_count_lines (sku);
CREATE INDEX ix_cycle_count_lines_warehouse ON cycle_count_lines (warehouse);
CREATE INDEX ix_cycle_count_lines_inventory_item_location_id ON cycle_count_lines (inventory_item_location_id);
CREATE INDEX ix_cycle_count_lines_inventory_location ON cycle_count_lines (inventory_location);
CREATE INDEX ix_fulfillment_lines_order_line_id ON fulfillment_lines (order_line_id);
CREATE INDEX ix_fulfillment_lines_inventory_item_location_id ON fulfillment_lines (inventory_item_location_id);
CREATE INDEX ix_fulfillment_lines_warehouse ON fulfillment_lines (warehouse);
CREATE INDEX ix_fulfillment_lines_order_id ON fulfillment_lines (order_id);
CREATE INDEX ix_fulfillment_lines_status ON fulfillment_lines (status);
CREATE INDEX ix_fulfillment_lines_inventory_location ON fulfillment_lines (inventory_location);
CREATE INDEX ix_fulfillment_lines_sku ON fulfillment_lines (sku);
CREATE INDEX ix_fulfillment_lines_barcode ON fulfillment_lines (barcode);
CREATE INDEX ix_fulfillment_lines_item_id ON fulfillment_lines (item_id);
CREATE INDEX ix_fulfillment_lines_fulfillment_id ON fulfillment_lines (fulfillment_id);
CREATE INDEX ix_import_preview_rows_barcode ON import_preview_rows (barcode);
CREATE INDEX ix_import_preview_rows_existing_item_id ON import_preview_rows (existing_item_id);
CREATE INDEX ix_import_preview_rows_excluded ON import_preview_rows (excluded);
CREATE INDEX ix_import_preview_rows_product_name ON import_preview_rows (product_name);
CREATE INDEX ix_import_preview_rows_sku ON import_preview_rows (sku);
CREATE INDEX ix_import_preview_rows_preview_id ON import_preview_rows (preview_id);
CREATE INDEX ix_import_preview_rows_state ON import_preview_rows (state);
CREATE INDEX ix_stock_movements_to_inventory_location_id ON stock_movements (to_inventory_location_id);
CREATE INDEX ix_stock_movements_movement_group_id ON stock_movements (movement_group_id);
CREATE INDEX ix_stock_movements_sku ON stock_movements (sku);
CREATE INDEX ix_stock_movements_movement_source ON stock_movements (movement_source);
CREATE INDEX ix_stock_movements_inventory_item_id ON stock_movements (inventory_item_id);
CREATE INDEX ix_stock_movements_barcode ON stock_movements (barcode);
CREATE INDEX ix_stock_movements_reference_number ON stock_movements (reference_number);
CREATE INDEX ix_stock_movements_movement_type ON stock_movements (movement_type);
CREATE INDEX ix_stock_movements_inventory_location_id ON stock_movements (inventory_location_id);
CREATE INDEX ix_stock_movements_reference_type ON stock_movements (reference_type);
CREATE INDEX ix_stock_movements_inventory_item_location_id ON stock_movements (inventory_item_location_id);
CREATE INDEX ix_stock_movements_warehouse ON stock_movements (warehouse);
CREATE INDEX ix_stock_movements_inventory_location ON stock_movements (inventory_location);
CREATE INDEX ix_stock_movements_reference_id ON stock_movements (reference_id);
CREATE INDEX ix_stock_movements_created_at ON stock_movements (created_at);
CREATE INDEX ix_stock_movements_from_warehouse ON stock_movements (from_warehouse);
CREATE INDEX ix_stock_movements_from_inventory_location_id ON stock_movements (from_inventory_location_id);
CREATE INDEX ix_stock_movements_from_inventory_location ON stock_movements (from_inventory_location);
CREATE INDEX ix_stock_movements_to_warehouse ON stock_movements (to_warehouse);
CREATE INDEX ix_stock_movements_to_inventory_location ON stock_movements (to_inventory_location);
CREATE INDEX ix_inventory_transfer_lines_from_inventory_item_location_id ON inventory_transfer_lines (from_inventory_item_location_id);
CREATE INDEX ix_inventory_transfer_lines_transfer_id ON inventory_transfer_lines (transfer_id);
CREATE INDEX ix_inventory_transfer_lines_from_inventory_location ON inventory_transfer_lines (from_inventory_location);
CREATE INDEX ix_inventory_transfer_lines_to_inventory_item_location_id ON inventory_transfer_lines (to_inventory_item_location_id);
CREATE INDEX ix_inventory_transfer_lines_to_warehouse ON inventory_transfer_lines (to_warehouse);
CREATE INDEX ix_inventory_transfer_lines_inventory_item_id ON inventory_transfer_lines (inventory_item_id);
CREATE INDEX ix_inventory_transfer_lines_sku ON inventory_transfer_lines (sku);
CREATE INDEX ix_inventory_transfer_lines_barcode ON inventory_transfer_lines (barcode);
CREATE INDEX ix_inventory_transfer_lines_from_warehouse ON inventory_transfer_lines (from_warehouse);
CREATE INDEX ix_inventory_transfer_lines_to_inventory_location ON inventory_transfer_lines (to_inventory_location);
CREATE INDEX ix_stock_adjustment_lines_adjustment_id ON stock_adjustment_lines (adjustment_id);
CREATE INDEX ix_stock_adjustment_lines_inventory_location ON stock_adjustment_lines (inventory_location);
CREATE INDEX ix_stock_adjustment_lines_warehouse ON stock_adjustment_lines (warehouse);
CREATE INDEX ix_stock_adjustment_lines_inventory_item_id ON stock_adjustment_lines (inventory_item_id);
CREATE INDEX ix_stock_adjustment_lines_barcode ON stock_adjustment_lines (barcode);
CREATE INDEX ix_stock_adjustment_lines_sku ON stock_adjustment_lines (sku);
CREATE INDEX ix_stock_adjustment_lines_inventory_item_location_id ON stock_adjustment_lines (inventory_item_location_id);
CREATE INDEX ix_receipt_items_inventory_location_id ON receipt_items (inventory_location_id);
CREATE INDEX ix_receipt_items_received_date ON receipt_items (received_date);
CREATE INDEX ix_receipt_items_sku ON receipt_items (sku);
CREATE INDEX ix_receipt_items_warehouse ON receipt_items (warehouse);
CREATE INDEX ix_receipt_items_inventory_item_location_id ON receipt_items (inventory_item_location_id);
CREATE INDEX ix_receipt_items_receipt_id ON receipt_items (receipt_id);
CREATE INDEX ix_receipt_items_inventory_item_id ON receipt_items (inventory_item_id);
CREATE INDEX ix_receipt_items_inventory_location ON receipt_items (inventory_location);
CREATE INDEX ix_receipt_items_client ON receipt_items (client);
CREATE INDEX ix_receipt_items_line_status ON receipt_items (line_status);
CREATE INDEX ix_woocommerce_order_events_local_order_id ON woocommerce_order_events (local_order_id);
CREATE INDEX ix_woocommerce_order_events_event_type ON woocommerce_order_events (event_type);
CREATE INDEX ix_woocommerce_order_events_woo_order_id ON woocommerce_order_events (woo_order_id);
CREATE INDEX ix_woocommerce_order_events_created_at ON woocommerce_order_events (created_at);
CREATE INDEX ix_pick_lines_inventory_location ON pick_lines (inventory_location);
CREATE INDEX ix_pick_lines_order_id ON pick_lines (order_id);
CREATE INDEX ix_pick_lines_stock_movement_id ON pick_lines (stock_movement_id);
CREATE INDEX ix_pick_lines_sku ON pick_lines (sku);
CREATE INDEX ix_pick_lines_status ON pick_lines (status);
CREATE INDEX ix_pick_lines_inventory_item_location_id ON pick_lines (inventory_item_location_id);
CREATE INDEX ix_pick_lines_barcode ON pick_lines (barcode);
CREATE INDEX ix_pick_lines_item_id ON pick_lines (item_id);
CREATE INDEX ix_pick_lines_warehouse ON pick_lines (warehouse);
CREATE INDEX ix_pick_lines_stock_reduced_at ON pick_lines (stock_reduced_at);
CREATE INDEX ix_pick_lines_pick_id ON pick_lines (pick_id);
CREATE INDEX ix_pick_lines_order_line_id ON pick_lines (order_line_id);
CREATE INDEX ix_pick_lines_idempotency_key ON pick_lines (idempotency_key);
CREATE INDEX ix_inventory_items_woo_product_type ON inventory_items (woo_product_type);
CREATE INDEX ix_inventory_items_sku ON inventory_items (sku);
CREATE INDEX ix_inventory_items_woo_sync_status ON inventory_items (woo_sync_status);
CREATE INDEX ix_inventory_items_barcode ON inventory_items (barcode);
CREATE INDEX ix_inventory_items_woo_stock_status ON inventory_items (woo_stock_status);
CREATE INDEX ix_inventory_items_category ON inventory_items (category);
CREATE INDEX ix_inventory_items_woo_product_variation ON inventory_items (woo_product_id, woo_variation_id);
CREATE INDEX ix_inventory_items_warehouse ON inventory_items (warehouse);
CREATE INDEX ix_inventory_items_client ON inventory_items (client);
CREATE INDEX ix_inventory_items_woo_variation_id ON inventory_items (woo_variation_id);
CREATE INDEX ix_inventory_items_active ON inventory_items (active);
CREATE INDEX ix_inventory_items_woo_status ON inventory_items (woo_status);
CREATE INDEX ix_inventory_items_woo_last_synced_at ON inventory_items (woo_last_synced_at);
CREATE INDEX ix_inventory_items_inventory_location ON inventory_items (inventory_location);
CREATE INDEX ix_inventory_items_brand ON inventory_items (brand);
CREATE INDEX ix_inventory_items_woo_product_id ON inventory_items (woo_product_id);
CREATE INDEX ix_inventory_items_non_inventory ON inventory_items (non_inventory);
CREATE INDEX ix_orders_reporting_date ON orders (COALESCE(placed_on, date_created, completed_on, created_at)) WHERE (is_historical_snapshot = false OR historical_source_present = true);
CREATE INDEX ix_orders_reporting_customer_date ON orders (LOWER(TRIM(customer_email)), COALESCE(placed_on, date_created, completed_on, created_at)) WHERE (is_historical_snapshot = false OR historical_source_present = true);
CREATE INDEX ix_woocommerce_sync_errors_remote_line_item_id ON woocommerce_sync_errors (remote_line_item_id);
CREATE INDEX ix_woocommerce_sync_errors_sku ON woocommerce_sync_errors (sku);
CREATE INDEX ix_woocommerce_sync_errors_remote_variation_id ON woocommerce_sync_errors (remote_variation_id);
CREATE INDEX ix_woocommerce_sync_errors_remote_product_id ON woocommerce_sync_errors (remote_product_id);
CREATE INDEX ix_woocommerce_sync_errors_remote_order_id ON woocommerce_sync_errors (remote_order_id);
CREATE INDEX ix_woocommerce_sync_errors_barcode ON woocommerce_sync_errors (barcode);
CREATE INDEX ix_woocommerce_sync_errors_created_at ON woocommerce_sync_errors (created_at);
CREATE INDEX ix_woocommerce_sync_errors_sync_run_id ON woocommerce_sync_errors (sync_run_id);
CREATE INDEX ix_woo_writeback_queue_entity_id ON woo_writeback_queue (entity_id);
CREATE INDEX ix_woo_writeback_queue_requested_by ON woo_writeback_queue (requested_by);
CREATE INDEX ix_woo_writeback_queue_approved_by ON woo_writeback_queue (approved_by);
CREATE INDEX ix_woo_writeback_queue_entity_type ON woo_writeback_queue (entity_type);
CREATE INDEX ix_woo_writeback_queue_woo_order_id ON woo_writeback_queue (woo_order_id);
CREATE INDEX ix_woo_writeback_queue_sent_at ON woo_writeback_queue (sent_at);
CREATE INDEX ix_woo_writeback_queue_allowed_host ON woo_writeback_queue (allowed_host);
CREATE INDEX ix_woo_writeback_queue_created_at ON woo_writeback_queue (created_at);
CREATE INDEX ix_woo_writeback_queue_environment ON woo_writeback_queue (environment);
CREATE INDEX ix_woo_writeback_queue_woo_product_id ON woo_writeback_queue (woo_product_id);
CREATE INDEX ix_woo_writeback_queue_approved_at ON woo_writeback_queue (approved_at);
CREATE INDEX ix_woo_writeback_queue_status ON woo_writeback_queue (status);
CREATE INDEX ix_woo_writeback_queue_dry_run ON woo_writeback_queue (dry_run);
CREATE INDEX ix_woo_writeback_queue_operation_type ON woo_writeback_queue (operation_type);
CREATE INDEX ix_woo_writeback_queue_updated_at ON woo_writeback_queue (updated_at);
CREATE INDEX ix_woo_writeback_queue_woo_variation_id ON woo_writeback_queue (woo_variation_id);
CREATE INDEX ix_woo_writeback_queue_woo_entity_id ON woo_writeback_queue (woo_entity_id);
CREATE INDEX ix_woo_stock_sync_jobs_status ON woo_stock_sync_jobs (status);
CREATE INDEX ix_woo_stock_sync_jobs_idempotency_key ON woo_stock_sync_jobs (idempotency_key);
CREATE INDEX ix_woo_stock_sync_jobs_updated_at ON woo_stock_sync_jobs (updated_at);
CREATE INDEX ix_woo_stock_sync_jobs_completed_at ON woo_stock_sync_jobs (completed_at);
CREATE INDEX ix_woo_stock_sync_jobs_requested_by ON woo_stock_sync_jobs (requested_by);
CREATE INDEX ix_woo_stock_sync_jobs_created_at ON woo_stock_sync_jobs (created_at);
CREATE INDEX ix_woo_stock_sync_jobs_started_at ON woo_stock_sync_jobs (started_at);
COMMIT;
