import { Component, HostListener, OnInit, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { forkJoin } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { toApiProblem } from '../../../core/utils/problem';
import { components } from '../../../core/api/master-data-schema';
import { ORGANIZATION_SERVICE } from '../../../core/services/organization.service';
import { COMPANY_ADDRESS_SERVICE } from '../../../core/services/company-address.service';
import { APP_CONFIG } from '../../../core/config/app-config';
import { PROJECT_SERVICE } from '../../../core/services/project.service';
import { SHIPMENT_PRODUCT_SERVICE } from '../../../core/services/shipment-product.service';
import { ASSIGNMENT_SERVICE } from '../../../core/services/assignment.service';
import { DIRECTORY_SERVICE } from '../../../core/services/directory.service';
import { CATALOG_SERVICE } from '../../../core/services/catalog.service';
import { COMMERCIAL_PARTIES_SERVICE } from '../../../core/services/commercial-parties.service';
import { AuthStore } from '../../../core/services/auth.store';
import { NotificationService } from '../../../core/services/notification.service';
import { Project, isApiProblemError } from '../../../core/models/project.model';
import { ProjectProduct } from '../../../core/models/master-data.model';
import { PageHeaderComponent } from '../../../shared/components/page-header/page-header.component';
import { PanelComponent } from '../../../shared/components/panel/panel.component';
import { BadgeTone, StatusBadgeComponent } from '../../../shared/components/status-badge/status-badge.component';
import { IconComponent } from '../../../shared/components/icon/icon.component';

type FormData = components['schemas']['ShipmentForms'];
type FormSection = FormData['sections'][number];
type FormRow = Record<string, string>;
type SaveError = { sectionKey: string; field: string | null; message: string };

@Component({
  selector: 'app-shipment-forms',
  imports: [FormsModule, RouterLink, PageHeaderComponent, PanelComponent, StatusBadgeComponent, IconComponent],
  templateUrl: './shipment-forms.component.html',
  styleUrl: './shipment-forms.component.scss',
})
export class ShipmentFormsComponent implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly route = inject(ActivatedRoute);
  private readonly projects = inject(PROJECT_SERVICE);
  private readonly products = inject(SHIPMENT_PRODUCT_SERVICE);
  private readonly assignments = inject(ASSIGNMENT_SERVICE);
  private readonly directory = inject(DIRECTORY_SERVICE);
  private readonly catalog = inject(CATALOG_SERVICE);
  private readonly organizations = inject(ORGANIZATION_SERVICE);
  private readonly addresses = inject(COMPANY_ADDRESS_SERVICE);
  private readonly parties = inject(COMMERCIAL_PARTIES_SERVICE);
  private readonly auth = inject(AuthStore);
  private readonly notifications = inject(NotificationService);

  readonly id = this.route.snapshot.paramMap.get('id')!;
  readonly base = `${APP_CONFIG.apiBaseUrl}/projects/${this.id}/forms`;

  readonly loading = signal(true);
  readonly error = signal('');
  readonly saving = signal(false);
  readonly savingKey = signal<string | null>(null);
  readonly dirty = signal(false);
  readonly dirtyKeys = signal<string[]>([]);
  readonly saveErrors = signal<SaveError[]>([]);
  readonly activeSection = signal('INVOICE');
  private readonly unsaved = new Set<string>();
  private readonly dataRevision = signal(0);

  readonly countries = signal<{ code: string; name: string }[]>([]);
  readonly companyDetails = signal<{ name: string; details: string[] }[]>([]);
  readonly pendingDetails = signal(0);
  readonly project = signal<Project | null>(null);
  readonly forms = signal<FormData | null>(null);
  readonly lines = signal<ProjectProduct[]>([]);
  readonly summary = signal<{ label: string; value: string }[]>([]);
  readonly productNames = signal<Record<string, string>>({});
  editable: string[] = [];

  protected readonly pageTitle = computed(() => {
    const reference = this.project()?.reference;
    return reference ? `Shipment forms — ${reference}` : 'Shipment forms';
  });

  protected readonly productTotals = computed(() => {
    let cartons = 0;
    let net = 0;
    let gross = 0;
    for (const line of this.lines()) {
      cartons += line.cartonCount ?? 0;
      net += Number.parseFloat(line.netWeightKg ?? '') || 0;
      gross += Number.parseFloat(line.grossWeightKg ?? '') || 0;
    }
    return { cartons, net: Math.round(net * 1000) / 1000, gross: Math.round(gross * 1000) / 1000 };
  });

  /** Read-only rows derived from CATCH_CERTIFICATES for the Shipping List annex. */
  protected readonly inheritedCatch = computed(() => {
    this.dataRevision();
    const rows = (this.forms()?.data?.['CATCH_CERTIFICATES'] ?? []) as FormRow[];
    return rows
      .map((row) => ({
        vessel: (row['vessel'] ?? '').trim(),
        registration: (row['registration'] ?? '').trim(),
        lot: (row['lot'] ?? '').trim(),
        rawKg: (row['rawKg'] ?? '').trim(),
      }))
      .filter((row) => row.vessel || row.registration || row.lot || row.rawKg);
  });

  protected readonly inheritedCatchTotal = computed(() => {
    const total = this.inheritedCatch().reduce((sum, row) => sum + (Number.parseFloat(row.rawKg) || 0), 0);
    return Math.round(total * 1000) / 1000;
  });

  ngOnInit(): void {
    this.load();
  }

  @HostListener('window:beforeunload', ['$event'])
  protected warnBeforeUnload(event: BeforeUnloadEvent): void {
    if (this.dirty()) {
      event.preventDefault();
      event.returnValue = '';
    }
  }

  load(): void {
    if (this.dirty() && !window.confirm('Discard unsaved changes and reload?')) return;
    this.loading.set(true);
    this.error.set('');
    this.companyDetails.set([]);
    this.productNames.set({});
    this.pendingDetails.set(0);
    this.saveErrors.set([]);
    forkJoin({
      project: this.projects.get(this.id),
      forms: this.http.get<FormData>(this.base),
      products: this.products.listProducts(this.id),
      permissions: this.assignments.permissions(this.id),
      companies: this.directory.organizations(),
      countries: this.directory.countries(),
      ports: this.directory.ports(),
      parties: this.parties.get(this.id),
    }).subscribe({
      next: (r) => {
        if (
          r.project.version !== r.forms.projectVersion ||
          r.parties.version !== r.forms.projectVersion ||
          r.products.some((p) => p.projectVersion !== r.forms.projectVersion)
        ) {
          this.error.set('Shipment changed while loading. Reload before editing or printing.');
          this.loading.set(false);
          return;
        }
        this.countries.set(r.countries);
        const companyIds = new Set(
          [
            r.project.exporterId,
            ...r.project.producerIds,
            r.project.consigneeId,
            r.project.notifyPartyId,
            r.project.freightForwarderId,
            r.project.shippingLineId,
            r.parties.clientId,
            r.parties.importerId,
            r.parties.supplierId,
          ].filter((id): id is string => !!id),
        );
        this.pendingDetails.set(companyIds.size + new Set(r.products.map((p) => p.productId)).size);
        for (const id of companyIds)
          forkJoin({
            company: this.organizations.get(id),
            addresses: this.addresses.list(id),
          }).subscribe({
            next: ({ company, addresses }) => {
              this.companyDetails.update((all) => [
                ...all,
                {
                  name: company.legalName,
                  details: [
                    company.tradeName,
                    company.countryCode,
                    company.registrationNumber,
                    company.taxIdentifier,
                    company.email,
                    company.phone,
                    company.addressText,
                    ...addresses.map((a) =>
                      [
                        a.addressLine1,
                        a.addressLine2,
                        a.manualCity ?? a.cityId,
                        a.postalCode,
                        a.countryCode,
                      ]
                        .filter(Boolean)
                        .join(', '),
                    ),
                  ].filter((v): v is string => !!v),
                },
              ]);
              this.pendingDetails.update((n) => n - 1);
            },
            error: () => {
              this.error.set('Unable to load company details.');
              this.pendingDetails.update((n) => n - 1);
            },
          });
        const prepared = this.prepare(r.forms);
        this.project.set(r.project);
        this.forms.set(prepared);
        this.lines.set(r.products);
        this.editable = r.permissions.editableForms;
        const company = (id: string | null) =>
          r.companies.find((c) => c.id === id)?.legalName ?? id ?? '—';
        const port = (id: string | null) => r.ports.find((p) => p.id === id)?.name ?? id ?? '—';
        this.summary.set([
          { label: 'Reference', value: r.project.reference },
          { label: 'Exporter', value: company(r.project.exporterId) },
          { label: 'Producer', value: r.project.producerIds.map(company).join(', ') },
          { label: 'Consignee', value: company(r.project.consigneeId) },
          { label: 'Client', value: company(r.parties.clientId) },
          { label: 'Importer', value: company(r.parties.importerId) },
          { label: 'Supplier', value: company(r.parties.supplierId) },
          { label: 'Notify party', value: company(r.project.notifyPartyId) },
          { label: 'Forwarder', value: company(r.project.freightForwarderId) },
          { label: 'Carrier', value: company(r.project.shippingLineId) },
          { label: 'Destination country', value: r.project.destinationCountryCode ?? '—' },
          { label: 'Loading port', value: port(r.project.portOfLoadingId) },
          { label: 'Discharge port', value: port(r.project.portOfDischargeId) },
          { label: 'ETD', value: r.project.expectedDepartureDate ?? '—' },
          { label: 'Notes', value: r.project.notes ?? '—' },
        ]);
        for (const id of new Set(r.products.map((p) => p.productId)))
          this.catalog.getProduct(id).subscribe({
            next: (p) => {
              this.productNames.update((names) => ({
                ...names,
                [id]: [
                  p.name,
                  p.scientificName,
                  p.hsCode,
                  p.description,
                  p.processingMethod,
                  p.storageRequirements,
                ]
                  .filter(Boolean)
                  .join(' · '),
              }));
              this.pendingDetails.update((n) => n - 1);
            },
            error: () => {
              this.error.set('A product name could not be loaded. Reload before printing.');
              this.pendingDetails.update((n) => n - 1);
            },
          });
        this.unsaved.clear();
        this.dirtyKeys.set([]);
        this.dirty.set(false);
        this.saveErrors.set([]);
        this.activeSection.set(prepared.sections[0]?.key ?? 'INVOICE');
        this.loading.set(false);
      },
      error: () => {
        this.error.set('Unable to load shipment data.');
        this.loading.set(false);
      },
    });
  }

  private prepare(forms: FormData): FormData {
    for (const section of forms.sections) forms.data[section.key] ??= [{}];
    return forms;
  }

  protected canEdit(key: string): boolean {
    return this.auth.isAdmin() || this.editable.includes(key);
  }

  protected rows(key: string): FormRow[] {
    return (this.forms()?.data?.[key] ?? []) as FormRow[];
  }

  protected mark(key: string): void {
    this.unsaved.add(key);
    this.dirtyKeys.set([...this.unsaved]);
    this.dirty.set(true);
    this.dataRevision.update((n) => n + 1);
    this.clearErrors(key);
  }

  protected updateField(key: string, row: FormRow, fieldKey: string, value: string): void {
    row[fieldKey] = value;
    this.mark(key);
  }

  protected add(key: string): void {
    this.forms()!.data[key].push({});
    this.mark(key);
  }

  protected remove(key: string, index: number): void {
    this.forms()!.data[key].splice(index, 1);
    this.mark(key);
  }

  protected isDirty(key: string): boolean {
    return this.dirtyKeys().includes(key);
  }

  protected sectionFilled(section: FormSection): number {
    return this.rows(section.key).reduce(
      (count, row) => count + section.fields.filter((field) => (row[field.key] ?? '').trim() !== '').length,
      0,
    );
  }

  protected sectionTotal(section: FormSection): number {
    return this.rows(section.key).length * section.fields.length;
  }

  protected sectionStatus(section: FormSection): { label: string; tone: BadgeTone } {
    const total = this.sectionTotal(section);
    const filled = this.sectionFilled(section);
    if (total === 0 || filled === 0) return { label: 'Empty', tone: 'neutral' };
    if (filled === total) return { label: 'Complete', tone: 'success' };
    return { label: 'In progress', tone: 'info' };
  }

  protected fieldError(sectionKey: string, fieldKey: string): string | null {
    return (
      this.saveErrors().find((item) => item.sectionKey === sectionKey && item.field === fieldKey)?.message ??
      null
    );
  }

  protected sectionError(sectionKey: string): string | null {
    return (
      this.saveErrors().find((item) => item.sectionKey === sectionKey && item.field === null)?.message ?? null
    );
  }

  protected jumpTo(key: string): void {
    this.activeSection.set(key);
    const element = document.getElementById(`section-${key}`);
    element?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }

  protected save(key: string): void {
    if (!this.canEdit(key) || this.saving()) return;
    this.saving.set(true);
    this.savingKey.set(key);
    this.clearErrors(key);
    this.putSection(key).subscribe({
      next: (saved) => {
        const forms = this.forms()!;
        forms.projectVersion = saved.projectVersion;
        this.clearDirty(key);
        this.saving.set(false);
        this.savingKey.set(null);
        this.notifications.success('Section saved.');
      },
      error: (error: unknown) => {
        this.saving.set(false);
        this.savingKey.set(null);
        this.handleSaveError(key, error);
      },
    });
  }

  protected saveAll(): void {
    const keys = this.dirtyKeys();
    if (!keys.length || this.saving()) return;
    this.saving.set(true);
    this.savingKey.set(null);
    this.saveErrors.set([]);
    const next = (index: number): void => {
      if (index >= keys.length) {
        this.saving.set(false);
        this.notifications.success('All changes saved.');
        return;
      }
      const key = keys[index];
      this.savingKey.set(key);
      this.putSection(key).subscribe({
        next: (saved) => {
          const forms = this.forms()!;
          forms.projectVersion = saved.projectVersion;
          this.clearDirty(key);
          next(index + 1);
        },
        error: (error: unknown) => {
          this.saving.set(false);
          this.savingKey.set(null);
          this.handleSaveError(key, error);
        },
      });
    };
    next(0);
  }

  protected print(): void {
    window.print();
  }

  private putSection(key: string) {
    const forms = this.forms()!;
    return this.http
      .put<FormData>(`${this.base}/${key}`, {
        expectedProjectVersion: forms.projectVersion,
        data: forms.data[key],
      })
      .pipe(catchError(toApiProblem));
  }

  private clearDirty(key: string): void {
    this.unsaved.delete(key);
    this.dirtyKeys.set([...this.unsaved]);
    this.dirty.set(this.unsaved.size > 0);
  }

  private clearErrors(key: string): void {
    this.saveErrors.update((errors) => errors.filter((item) => item.sectionKey !== key));
  }

  private handleSaveError(key: string, error: unknown): void {
    if (isApiProblemError(error)) {
      const detail = error.problem.detail ?? 'Unable to save.';
      const fieldErrors: SaveError[] = error.fieldErrors.map((item) => ({
        sectionKey: key,
        field: item.field ?? null,
        message: item.message ?? detail,
      }));
      this.saveErrors.set(
        fieldErrors.length ? fieldErrors : [{ sectionKey: key, field: null, message: detail }],
      );
      this.notifications.error(detail);
    } else {
      const message = 'Unable to save. Reload if the shipment changed.';
      this.saveErrors.set([{ sectionKey: key, field: null, message }]);
      this.notifications.error(message);
    }
  }
}
