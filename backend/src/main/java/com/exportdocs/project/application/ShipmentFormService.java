package com.exportdocs.project.application;

import com.exportdocs.project.infrastructure.*;
import com.fasterxml.jackson.databind.JsonNode;
import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.*;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.annotation.Isolation;

@Service
public class ShipmentFormService {
    public record Field(String key,String label,String type,String hint) {}
    public record Section(String key,String title,boolean repeatable,List<Field> fields,String description) {}
    public record Forms(long projectVersion,List<Section> sections,Map<String,JsonNode> data) {}
    private static Field text(String key,String label,String hint) { return new Field(key,label,"text",hint); }
    private static Field country(String key,String label,String hint) { return new Field(key,label,"country",hint); }
    private static Field date(String key,String label,String hint) { return new Field(key,label,"date",hint); }
    private static Field weight(String key,String label,String hint) { return new Field(key,label,"decimal",hint); }
    private static Section section(String key,String title,boolean repeatable,String description,Field... fields) { return new Section(key,title,repeatable,List.of(fields),description); }
    private static final List<Section> SECTIONS=List.of(
        section("INVOICE","Invoice",false,"Commercial invoice header details.",text("number","Invoice number","e.g. INV-2026-001"),date("date","Invoice date","YYYY-MM-DD"),text("paymentTerms","Payment terms","e.g. 30 days"),text("incoterm","Incoterm","e.g. CIF, FOB"),text("notes","Notes","Optional internal notes")),
        section("PACKING_LIST","Packing list",false,"Packing list header details; product lines are maintained in shipment products.",text("number","Packing list number","e.g. PL-2026-001"),date("date","Packing date","YYYY-MM-DD"),text("packaging","Packaging","e.g. cartons"),text("storage","Storage conditions","e.g. frozen at -18 °C"),text("notes","Notes","Optional internal notes")),
        section("CATCH_CERTIFICATES","Catch certificate",true,"Catch certificate records and raw catch quantities.",text("certificateNumber","Certificate number","Catch certificate reference"),text("vessel","Fishing vessel","Fishing vessel name"),text("registration","Vessel registration","Vessel registration number"),country("flag","Flag country","ISO country code"),text("lot","Catch lot","Catch lot reference"),date("catchDate","Catch date","YYYY-MM-DD"),date("landingDate","Landing date","YYYY-MM-DD, on or after catch date"),text("area","Catch area","Fishing area / FAO zone"),weight("rawKg","Raw catch (kg)","kg, up to 3 decimals")),
        section("PROCESSING","Processing statement",true,"Processing batch references, dates and methods.",text("batch","Batch reference","Batch reference"),text("catchLot","Source catch lot","Source catch lot reference"),date("productionDate","Production date","YYYY-MM-DD"),date("expiryDate","Expiry date","YYYY-MM-DD, on or after production"),text("method","Processing method","e.g. frozen, gutted"),text("notes","Notes","Optional internal notes")),
        section("TRANSPORT","Transport",true,"Vessel, voyage, container, seal and lock details.",text("vessel","Shipping vessel","Shipping vessel name"),text("voyage","Voyage","Voyage number"),text("container","Container number","ISO container, e.g. MSKU1234567"),text("seal","Seal number","Seal number (distinct from lock)"),text("lock","Lock number","Lock number (may be added late)"),date("eta","Estimated arrival","YYYY-MM-DD"),text("notes","Notes","Optional internal notes")),
        section("BILL_OF_LADING","Bill of lading",false,"Carrier bill of lading reference and freight details.",text("carrierReference","Carrier BL reference","Carrier BL reference"),date("onBoardDate","On-board date","YYYY-MM-DD"),text("freightTerms","Freight terms","e.g. prepaid, collect"),text("notes","Notes","Optional internal notes")),
        section("HEALTH_CERTIFICATE","Health certificate",false,"Official health certificate reference and inspection details.",text("reference","Official reference","Official reference"),text("authority","Issuing authority","Issuing authority"),date("issueDate","Issue date","YYYY-MM-DD"),text("inspection","Inspection details","Inspection details"),text("notes","Notes","Optional internal notes")),
        section("CERTIFICATE_OF_ORIGIN","Certificate of origin",false,"Certificate of origin reference and issuing details.",text("reference","Official reference","Official reference"),country("originCountry","Country of origin","ISO country code"),text("authority","Issuing authority","Issuing authority"),date("issueDate","Issue date","YYYY-MM-DD"),text("notes","Notes","Optional internal notes")),
        section("SHIPPING_LIST","Shipping list",false,"Vessels and catch quantities are inherited from catch records.",text("reference","Annex reference","Annex reference"),text("notes","Notes","Vessels and catch quantities are inherited from catch records"))
    );
    private final ProjectRepository projects;
    private final ProjectDetailsStore details;
    private final ProjectActorProvider actors;
    private final ShipmentFormStore forms;
    public ShipmentFormService(ProjectRepository projects,ProjectDetailsStore details,ProjectActorProvider actors,ShipmentFormStore forms) {
        this.projects=projects;this.details=details;this.actors=actors;this.forms=forms;
    }
    @Transactional(readOnly=true,isolation=Isolation.REPEATABLE_READ)
    public Forms get(UUID id) {
        read(id);
        var project=projects.findById(id).orElseThrow(ProjectProblem::notFound);
        return new Forms(project.getVersion(),SECTIONS,forms.list(id));
    }
    @Transactional
    public Forms save(UUID id,String key,long expectedVersion,JsonNode data) {
        read(id);
        var project=projects.findForUpdate(id).orElseThrow(ProjectProblem::notFound);
        var actor=read(id);
        if (!actor.canWrite() || !details.canEditForm(id,actor,key)) throw new ProjectProblem(403,"Form edit assignment required.",List.of());
        var section=SECTIONS.stream().filter(s->s.key().equals(key)).findFirst().orElseThrow(ProjectProblem::notFound);
        if (project.getVersion()!=expectedVersion) throw ProjectProblem.field(409,"expectedProjectVersion","stale_version","Shipment changed. Reload before saving.");
        validate(section,data);
        if (!Objects.equals(forms.list(id).get(key),data)) {
            details.auditContext(actor.id());
            forms.save(id,key,data);
            project.touch();projects.flush();
        }
        return new Forms(project.getVersion(),SECTIONS,forms.list(id));
    }
    private ProjectActor read(UUID id) {
        var actor=actors.current();
        if (!actor.canRead()) throw new ProjectProblem(403,"Read permission required.",List.of());
        if (!details.visible(id,actor)) throw ProjectProblem.notFound();
        return actor;
    }
    private void validate(Section section,JsonNode data) {
        if(data==null || !data.isArray() || data.size()>(section.repeatable()?500:1)) throw ProjectProblem.field(400,"data","invalid","Invalid number of form records.");
        Set<String> containers=new HashSet<>();
        for(var row:data) {
            if(!row.isObject()) throw ProjectProblem.field(400,"data","invalid","Each record must be an object.");
            row.fields().forEachRemaining(entry->{
                var field=section.fields().stream().filter(f->f.key().equals(entry.getKey())).findFirst()
                    .orElseThrow(()->ProjectProblem.field(400,entry.getKey(),"unknown","Unknown form field."));
                var value=entry.getValue();
                if(!value.isTextual() || value.textValue().length()>2000) throw ProjectProblem.field(400,field.key(),"invalid","Use text up to 2000 characters.");
                String text=value.textValue();
                if(text.isBlank()) return;
                if(field.type().equals("country") && !Set.of(Locale.getISOCountries()).contains(text)) throw ProjectProblem.field(400,field.key(),"invalid","Choose an ISO country.");
                if(field.type().equals("decimal") && !text.matches("[0-9]{1,15}(\\.[0-9]{1,3})?")) throw ProjectProblem.field(400,field.key(),"invalid","Use a nonnegative weight with up to three decimal places.");
                if(field.type().equals("date")) try { if(!text.matches("[0-9]{4}-[0-9]{2}-[0-9]{2}")) throw new IllegalArgumentException(); LocalDate.parse(text); }
                    catch(RuntimeException e) { throw ProjectProblem.field(400,field.key(),"invalid","Use a valid ISO date."); }
            });
            switch(section.key()) {
                case "CATCH_CERTIFICATES" -> validateCatchRow(row);
                case "PROCESSING" -> validateProcessingRow(row);
                case "TRANSPORT" -> validateTransportRow(row,containers);
                default -> {}
            }
        }
    }
    private static String value(JsonNode row,String key) {
        JsonNode node=row.get(key);
        if(node==null || !node.isTextual()) return null;
        String text=node.textValue().strip();
        return text.isEmpty()?null:text;
    }
    private static LocalDate dateValue(JsonNode row,String key) {
        String text=value(row,key);
        return text==null?null:LocalDate.parse(text);
    }
    private void validateCatchRow(JsonNode row) {
        LocalDate caught=dateValue(row,"catchDate"), landed=dateValue(row,"landingDate");
        if(caught!=null && landed!=null && caught.isAfter(landed))
            throw ProjectProblem.field(400,"landingDate","invalid","Landing date must be on or after the catch date.");
        String raw=value(row,"rawKg");
        if(raw!=null && new BigDecimal(raw).signum()<=0)
            throw ProjectProblem.field(400,"rawKg","invalid","Raw catch must be greater than zero.");
    }
    private void validateProcessingRow(JsonNode row) {
        LocalDate production=dateValue(row,"productionDate"), expiry=dateValue(row,"expiryDate");
        if(production!=null && expiry!=null && production.isAfter(expiry))
            throw ProjectProblem.field(400,"expiryDate","invalid","Expiry date must be on or after the production date.");
    }
    private void validateTransportRow(JsonNode row,Set<String> containers) {
        String container=value(row,"container");
        if(container==null) return;
        String normalized=container.toUpperCase(Locale.ROOT);
        if(!normalized.matches("[A-Z]{3}[UJZ][0-9]{7}"))
            throw ProjectProblem.field(400,"container","invalid","Use the 11-character ISO container format, e.g. MSKU1234567.");
        if(!containers.add(normalized))
            throw ProjectProblem.field(400,"container","duplicate","Container numbers must be unique within the shipment.");
    }
}
